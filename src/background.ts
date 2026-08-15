/**
 * Background service worker (MV3).
 *
 * Responsibilities (spec §6.1):
 *  - Observe .m3u8 GET requests via chrome.webRequest and record them.
 *  - De-duplicate by URL: a live playlist re-fetches every few seconds, so we
 *    update lastSeen/count on the existing entry rather than growing the list.
 *  - Persist to chrome.storage.local under `capturedPlaylists`, capped at
 *    MAX_CAPTURED_PLAYLISTS entries (oldest evicted first).
 *  - Manage the offscreen document lifecycle on demand (create when a
 *    download starts, don't keep it alive when idle).
 *  - Relay messages between the popup and the offscreen document, since the
 *    popup has no direct connection to the offscreen document.
 *
 * Permission justifications (Chrome Web Store review requires these to be
 * documented in-code):
 *  - "webRequest" + host_permissions "<all_urls>": required to observe
 *    .m3u8 GET requests initiated by the active tab, across arbitrary sites.
 *    We do not modify or block any requests, only observe metadata.
 *  - "downloads": required to save the final remuxed .mp4 to disk via
 *    chrome.downloads.download(). Actual download calls happen in the
 *    offscreen document, but the permission must be declared here.
 *  - "storage": persists the captured playlist list, download history, and
 *    user settings across browser sessions.
 *  - "tabs": needed to read the source tab's title/URL when a playlist is
 *    captured, for filename templating and the popup's "source tab" display.
 *  - "offscreen": MV3 service workers are ephemeral and cannot reliably hold
 *    large in-memory buffers or run long-lived fetch/decrypt/mux pipelines.
 *    An offscreen document provides a persistent DOM-having context for the
 *    Download Orchestrator without showing a visible window.
 */

import type {
  CapturedPlaylist,
  DownloadHistoryEntry,
  ExtensionMessage,
  SaveFileResponse,
  Settings,
  StorageSchema,
} from "./types";
import { DEFAULT_SETTINGS, MAX_CAPTURED_PLAYLISTS, STORAGE_KEYS, mergeSettings } from "./types";

const M3U8_URL_PATTERN = /\.m3u8(\?|#|$)/i;
const OFFSCREEN_DOCUMENT_PATH = "offscreen/offscreen.html";

// ---------------------------------------------------------------------------
// webRequest capture
// ---------------------------------------------------------------------------

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.method !== "GET") return;
    if (details.tabId < 0) return; // ignore requests not tied to a tab
    if (!M3U8_URL_PATTERN.test(details.url)) return;

    void handleCapturedPlaylistUrl(details.url, details.tabId, details.requestId);
  },
  { urls: ["<all_urls>"] },
);

async function handleCapturedPlaylistUrl(
  url: string,
  tabId: number,
  requestId: string,
): Promise<void> {
  let tabTitle = "";
  let tabUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    tabTitle = tab.title ?? "";
    tabUrl = tab.url ?? "";
  } catch {
    // Tab may have already closed; still record the playlist with blanks.
  }

  const now = Date.now();
  const list = await getCapturedPlaylists();

  const existing = list.find((entry) => entry.url === url);
  if (existing) {
    existing.lastSeen = now;
    existing.count += 1;
    // Keep tab metadata fresh in case the same URL is seen from a
    // navigated/updated tab.
    if (tabTitle) existing.tabTitle = tabTitle;
    if (tabUrl) existing.tabUrl = tabUrl;
  } else {
    const entry: CapturedPlaylist = {
      id: `${requestId}-${now}`,
      url,
      tabId,
      tabTitle,
      tabUrl,
      firstSeen: now,
      lastSeen: now,
      count: 1,
    };
    list.unshift(entry);
  }

  const capped = list.slice(0, MAX_CAPTURED_PLAYLISTS);
  await chrome.storage.local.set({ [STORAGE_KEYS.capturedPlaylists]: capped });

  // Notify the popup (if open) that the list changed. Popup may not be
  // listening; sendMessage rejections when there's no receiver are expected
  // and safely ignored.
  chrome.runtime.sendMessage({ type: "CAPTURED_PLAYLISTS_UPDATED" }).catch(() => {
    /* no listener open, fine */
  });
}

async function getCapturedPlaylists(): Promise<CapturedPlaylist[]> {
  const result = (await chrome.storage.local.get(
    STORAGE_KEYS.capturedPlaylists,
  )) as Partial<StorageSchema>;
  return result.capturedPlaylists ?? [];
}

// ---------------------------------------------------------------------------
// Offscreen document lifecycle
// ---------------------------------------------------------------------------

let creatingOffscreenPromise: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)],
  });

  if (existingContexts.length > 0) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
      justification:
        "Runs the HLS download/decrypt/mux pipeline in a persistent DOM " +
        "context so large in-memory segment buffers survive independent of " +
        "the ephemeral service worker, and hosts the libav.js Mux Worker.",
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

/**
 * Tear down the offscreen document when there is no active job. Called by
 * the offscreen document itself once it has no in-flight jobs left, via the
 * "OFFSCREEN_IDLE" message (handled below).
 */
async function closeOffscreenDocumentIfIdle(): Promise<void> {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (existingContexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}

// ---------------------------------------------------------------------------
// Message relay: popup <-> background <-> offscreen
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  void routeMessage(message, sender);
  // Not using sendResponse synchronously anywhere; all relays are fire-and-forget
  // via chrome.runtime.sendMessage from the target context back to the popup.
  return false;
});

async function routeMessage(
  message: ExtensionMessage,
  sender: chrome.runtime.MessageSender,
): Promise<void> {
  switch (message.type) {
    case "ENSURE_OFFSCREEN":
      await ensureOffscreenDocument();
      return;

    case "START_DOWNLOAD":
    case "STOP_AND_SAVE":
    case "RETRY_DOWNLOAD":
    case "SELECT_VARIANT":
    case "RENAME_DOWNLOAD":
      // These originate in the popup and must reach the offscreen document.
      await ensureOffscreenDocument();
      chrome.runtime.sendMessage(message).catch((err) => {
        console.error("[background] failed to relay message to offscreen:", err);
      });
      return;

    case "DOWNLOAD_PROGRESS":
    case "PROMPT_VARIANT":
    case "DOWNLOAD_COMPLETE":
    case "DOWNLOAD_ERROR":
      // These originate in the offscreen document and must reach the popup.
      // The popup may not be open; ignore "no receiver" errors, the popup
      // re-syncs current job state from storage/offscreen when it reopens.
      chrome.runtime.sendMessage(message).catch(() => {
        /* popup not open, fine */
      });
      return;

    default:
      // "CAPTURED_PLAYLISTS_UPDATED" and anything else needs no relay logic.
      return;
  }
}

// A lightweight custom message (not part of ExtensionMessage union, kept
// internal to background<->offscreen) so the offscreen document can signal
// it has no more in-flight jobs and it's safe to tear it down.
chrome.runtime.onMessage.addListener((message: { type?: string }) => {
  if (message?.type === "OFFSCREEN_IDLE") {
    void closeOffscreenDocumentIfIdle();
  }
});

// ---------------------------------------------------------------------------
// Offscreen document proxy requests (spec §6.3/§6.1 notes on offscreen API
// restrictions): the offscreen document only has chrome.runtime, so it
// can't read settings from chrome.storage or call chrome.downloads.download()
// itself. It sends GET_SETTINGS_REQUEST / SAVE_FILE_REQUEST here and awaits
// the response via chrome.runtime.sendMessage's returned Promise.
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener(
  (message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === "GET_SETTINGS_REQUEST") {
      void getSettings().then(sendResponse);
      return true; // keep the message channel open for the async sendResponse
    }

    if (message.type === "SAVE_FILE_REQUEST") {
      void handleSaveFileRequest(message).then(sendResponse);
      return true;
    }

    return false;
  },
);

// ---------------------------------------------------------------------------
// Download completion tracking
//
// chrome.downloads.download() resolving only means the download *started*
// — it says nothing about whether the file actually finished writing to
// disk (the user might cancel a Save As prompt, disk could be full, etc).
// We track each download's real outcome via chrome.downloads.onChanged and
// only report success/failure once Chrome confirms it, so the popup can
// show something true rather than optimistic.
// ---------------------------------------------------------------------------

interface PendingDownload {
  resolve: (result: { status: "complete"; localPath?: string } | { status: "interrupted"; errorMessage: string }) => void;
}

const pendingDownloads = new Map<number, PendingDownload>();
const DOWNLOAD_COMPLETION_TIMEOUT_MS = 5 * 60 * 1000;

chrome.downloads.onChanged.addListener((delta) => {
  const pending = pendingDownloads.get(delta.id);
  if (!pending) return;

  if (delta.state?.current === "complete") {
    pendingDownloads.delete(delta.id);
    chrome.downloads
      .search({ id: delta.id })
      .then((results) => {
        pending.resolve({ status: "complete", localPath: results[0]?.filename });
      })
      .catch(() => {
        pending.resolve({ status: "complete" });
      });
  } else if (delta.state?.current === "interrupted") {
    pendingDownloads.delete(delta.id);
    const reason = delta.error?.current ?? "unknown reason";
    // USER_CANCELED covers cancelling a Save As prompt — worth a clearer
    // message than the raw Chrome error string.
    const errorMessage = reason === "USER_CANCELED" ? "Save was cancelled" : `Download interrupted: ${reason}`;
    pending.resolve({ status: "interrupted", errorMessage });
  }
});

function waitForDownloadOutcome(
  downloadId: number,
): Promise<{ status: "complete"; localPath?: string } | { status: "interrupted"; errorMessage: string }> {
  return new Promise((resolve) => {
    pendingDownloads.set(downloadId, { resolve });
    setTimeout(() => {
      if (pendingDownloads.delete(downloadId)) {
        resolve({ status: "interrupted", errorMessage: "Timed out waiting for the download to finish" });
      }
    }, DOWNLOAD_COMPLETION_TIMEOUT_MS);
  });
}

async function getSettings(): Promise<Settings> {
  const result = (await chrome.storage.local.get(STORAGE_KEYS.settings)) as Partial<StorageSchema>;
  return mergeSettings(result.settings);
}

async function handleSaveFileRequest(
  msg: Extract<ExtensionMessage, { type: "SAVE_FILE_REQUEST" }>,
): Promise<SaveFileResponse> {
  try {
    const settings = await getSettings();

    // blob: URLs created in the offscreen document are resolvable here
    // because both contexts share the same chrome-extension://<id> origin
    // (see the type comment on SaveFileRequestMessage in types.ts).
    const downloadId = await chrome.downloads.download({
      url: msg.blobUrl,
      filename: msg.filename,
      saveAs: settings.promptForSaveLocation,
    });

    const outcome = await waitForDownloadOutcome(downloadId);

    const entry: DownloadHistoryEntry = {
      id: msg.jobId,
      filename: msg.filename,
      sourceUrl: msg.sourceUrl,
      sizeBytes: msg.sizeBytes,
      completedAt: Date.now(),
      durationMs: msg.durationMs,
      downloadId,
      status: outcome.status,
      ...(outcome.status === "complete" ? { localPath: outcome.localPath } : { errorMessage: outcome.errorMessage }),
    };

    const existing = (await chrome.storage.local.get(
      STORAGE_KEYS.downloadHistory,
    )) as Partial<StorageSchema>;
    const history = existing.downloadHistory ?? [];
    history.unshift(entry);
    await chrome.storage.local.set({
      [STORAGE_KEYS.downloadHistory]: history.slice(0, 500),
    });

    // The popup may not be open; that's fine, it re-reads history from
    // storage each time it opens.
    chrome.runtime
      .sendMessage({ type: "DOWNLOAD_COMPLETE", jobId: msg.jobId, entry })
      .catch(() => {});

    if (outcome.status === "interrupted") {
      return { ok: false, message: outcome.errorMessage, entry };
    }
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Default settings on install
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  const result = (await chrome.storage.local.get(
    STORAGE_KEYS.settings,
  )) as Partial<StorageSchema>;
  if (!result.settings) {
    await chrome.storage.local.set({ [STORAGE_KEYS.settings]: DEFAULT_SETTINGS });
  }
});
