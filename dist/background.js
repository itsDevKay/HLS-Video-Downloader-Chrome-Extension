// src/types.ts
var DEFAULT_SETTINGS = {
  maxConcurrentFetches: 6,
  filenameTemplate: "{tabTitle}-{timestamp}.mp4",
  variantStrategy: "highest-bandwidth",
  promptForSaveLocation: false,
  segmentMaxRetries: 3,
  segmentRetryBaseDelayMs: 500,
  rateLimitDefaultBackoffMs: 2e3,
  rateLimitMaxBackoffMs: 3e4,
  rateLimitMaxRetries: 8
};
function mergeSettings(stored) {
  return { ...DEFAULT_SETTINGS, ...stored };
}
var STORAGE_KEYS = {
  capturedPlaylists: "capturedPlaylists",
  downloadHistory: "downloadHistory",
  settings: "settings"
};
var MAX_CAPTURED_PLAYLISTS = 200;

// src/background.ts
var M3U8_URL_PATTERN = /\.m3u8(\?|#|$)/i;
var OFFSCREEN_DOCUMENT_PATH = "offscreen/offscreen.html";
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.method !== "GET") return;
    if (details.tabId < 0) return;
    if (!M3U8_URL_PATTERN.test(details.url)) return;
    void handleCapturedPlaylistUrl(details.url, details.tabId, details.requestId);
  },
  { urls: ["<all_urls>"] }
);
async function handleCapturedPlaylistUrl(url, tabId, requestId) {
  let tabTitle = "";
  let tabUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    tabTitle = tab.title ?? "";
    tabUrl = tab.url ?? "";
  } catch {
  }
  const now = Date.now();
  const list = await getCapturedPlaylists();
  const existing = list.find((entry) => entry.url === url);
  if (existing) {
    existing.lastSeen = now;
    existing.count += 1;
    if (tabTitle) existing.tabTitle = tabTitle;
    if (tabUrl) existing.tabUrl = tabUrl;
  } else {
    const entry = {
      id: `${requestId}-${now}`,
      url,
      tabId,
      tabTitle,
      tabUrl,
      firstSeen: now,
      lastSeen: now,
      count: 1
    };
    list.unshift(entry);
  }
  const capped = list.slice(0, MAX_CAPTURED_PLAYLISTS);
  await chrome.storage.local.set({ [STORAGE_KEYS.capturedPlaylists]: capped });
  chrome.runtime.sendMessage({ type: "CAPTURED_PLAYLISTS_UPDATED" }).catch(() => {
  });
}
async function getCapturedPlaylists() {
  const result = await chrome.storage.local.get(
    STORAGE_KEYS.capturedPlaylists
  );
  return result.capturedPlaylists ?? [];
}
var creatingOffscreenPromise = null;
async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)]
  });
  if (existingContexts.length > 0) return;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
    justification: "Runs the HLS download/decrypt/mux pipeline in a persistent DOM context so large in-memory segment buffers survive independent of the ephemeral service worker, and hosts the libav.js Mux Worker."
  }).finally(() => {
    creatingOffscreenPromise = null;
  });
  await creatingOffscreenPromise;
}
async function closeOffscreenDocumentIfIdle() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]
  });
  if (existingContexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void routeMessage(message, sender);
  return false;
});
async function routeMessage(message, sender) {
  switch (message.type) {
    case "ENSURE_OFFSCREEN":
      await ensureOffscreenDocument();
      return;
    case "START_DOWNLOAD":
    case "STOP_AND_SAVE":
    case "RETRY_DOWNLOAD":
    case "SELECT_VARIANT":
    case "RENAME_DOWNLOAD":
      await ensureOffscreenDocument();
      chrome.runtime.sendMessage(message).catch((err) => {
        console.error("[background] failed to relay message to offscreen:", err);
      });
      return;
    case "DOWNLOAD_PROGRESS":
    case "PROMPT_VARIANT":
    case "DOWNLOAD_COMPLETE":
    case "DOWNLOAD_ERROR":
      chrome.runtime.sendMessage(message).catch(() => {
      });
      return;
    default:
      return;
  }
}
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "OFFSCREEN_IDLE") {
    void closeOffscreenDocumentIfIdle();
  }
});
chrome.runtime.onMessage.addListener(
  (message, _sender, sendResponse) => {
    if (message.type === "GET_SETTINGS_REQUEST") {
      void getSettings().then(sendResponse);
      return true;
    }
    if (message.type === "SAVE_FILE_REQUEST") {
      void handleSaveFileRequest(message).then(sendResponse);
      return true;
    }
    return false;
  }
);
var pendingDownloads = /* @__PURE__ */ new Map();
var DOWNLOAD_COMPLETION_TIMEOUT_MS = 5 * 60 * 1e3;
chrome.downloads.onChanged.addListener((delta) => {
  const pending = pendingDownloads.get(delta.id);
  if (!pending) return;
  if (delta.state?.current === "complete") {
    pendingDownloads.delete(delta.id);
    chrome.downloads.search({ id: delta.id }).then((results) => {
      pending.resolve({ status: "complete", localPath: results[0]?.filename });
    }).catch(() => {
      pending.resolve({ status: "complete" });
    });
  } else if (delta.state?.current === "interrupted") {
    pendingDownloads.delete(delta.id);
    const reason = delta.error?.current ?? "unknown reason";
    const errorMessage = reason === "USER_CANCELED" ? "Save was cancelled" : `Download interrupted: ${reason}`;
    pending.resolve({ status: "interrupted", errorMessage });
  }
});
function waitForDownloadOutcome(downloadId) {
  return new Promise((resolve) => {
    pendingDownloads.set(downloadId, { resolve });
    setTimeout(() => {
      if (pendingDownloads.delete(downloadId)) {
        resolve({ status: "interrupted", errorMessage: "Timed out waiting for the download to finish" });
      }
    }, DOWNLOAD_COMPLETION_TIMEOUT_MS);
  });
}
async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.settings);
  return mergeSettings(result.settings);
}
async function handleSaveFileRequest(msg) {
  try {
    const settings = await getSettings();
    const downloadId = await chrome.downloads.download({
      url: msg.blobUrl,
      filename: msg.filename,
      saveAs: settings.promptForSaveLocation
    });
    const outcome = await waitForDownloadOutcome(downloadId);
    const entry = {
      id: msg.jobId,
      filename: msg.filename,
      sourceUrl: msg.sourceUrl,
      sizeBytes: msg.sizeBytes,
      completedAt: Date.now(),
      durationMs: msg.durationMs,
      downloadId,
      status: outcome.status,
      ...outcome.status === "complete" ? { localPath: outcome.localPath } : { errorMessage: outcome.errorMessage }
    };
    const existing = await chrome.storage.local.get(
      STORAGE_KEYS.downloadHistory
    );
    const history = existing.downloadHistory ?? [];
    history.unshift(entry);
    await chrome.storage.local.set({
      [STORAGE_KEYS.downloadHistory]: history.slice(0, 500)
    });
    chrome.runtime.sendMessage({ type: "DOWNLOAD_COMPLETE", jobId: msg.jobId, entry }).catch(() => {
    });
    if (outcome.status === "interrupted") {
      return { ok: false, message: outcome.errorMessage, entry };
    }
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
chrome.runtime.onInstalled.addListener(async () => {
  const result = await chrome.storage.local.get(
    STORAGE_KEYS.settings
  );
  if (!result.settings) {
    await chrome.storage.local.set({ [STORAGE_KEYS.settings]: DEFAULT_SETTINGS });
  }
});
//# sourceMappingURL=background.js.map
