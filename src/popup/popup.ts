/**
 * Popup UI logic (spec §6.2). Kept framework-free and small since MV3
 * popups have a short-lived execution context — no heavy state management,
 * just direct DOM updates driven by chrome.storage and runtime messages.
 */

import type {
  CapturedPlaylist,
  DownloadHistoryEntry,
  DownloadProgressMessage,
  ExtensionMessage,
  PromptVariantMessage,
  Settings,
  StorageSchema,
  VariantChoice,
} from "../types";
import { DEFAULT_SETTINGS, STORAGE_KEYS, mergeSettings } from "../types";

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const tabButtons = document.querySelectorAll<HTMLButtonElement>(".tab-btn");
const tabPanels = document.querySelectorAll<HTMLElement>(".tab-panel");

tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab!;
    tabButtons.forEach((b) => {
      b.classList.toggle("active", b === btn);
      b.setAttribute("aria-selected", String(b === btn));
    });
    tabPanels.forEach((panel) => {
      panel.classList.toggle("active", panel.id === `tab-${target}`);
    });
    if (target === "history") void renderHistory();
  });
});

// ---------------------------------------------------------------------------
// Streams list
// ---------------------------------------------------------------------------

const streamsList = document.getElementById("streams-list") as HTMLUListElement;
const streamsEmpty = document.getElementById("streams-empty") as HTMLElement;
const streamRowTemplate = document.getElementById("stream-row-template") as HTMLTemplateElement;
const clearStreamsBtn = document.getElementById("clear-streams-btn") as HTMLButtonElement;

// jobId -> row elements, so progress messages can update the right row.
// A row is keyed first by playlist URL (for rendering) but once a download
// starts we also index by jobId.
const rowsByUrl = new Map<string, HTMLLIElement>();
const urlByJobId = new Map<string, string>();
const lastCompletedEntryByJobId = new Map<string, DownloadHistoryEntry>();

async function renderStreams(): Promise<void> {
  const result = (await chrome.storage.local.get(
    STORAGE_KEYS.capturedPlaylists,
  )) as Partial<StorageSchema>;
  const playlists = result.capturedPlaylists ?? [];

  streamsEmpty.hidden = playlists.length > 0;
  clearStreamsBtn.hidden = playlists.length === 0;
  streamsList.innerHTML = "";
  rowsByUrl.clear();

  for (const entry of playlists) {
    const row = buildStreamRow(entry);
    rowsByUrl.set(entry.url, row);
    streamsList.appendChild(row);
  }
}

clearStreamsBtn.addEventListener("click", async () => {
  const hasActiveDownload = urlByJobId.size > 0;
  const message = hasActiveDownload
    ? "Clear the detected streams list? Any download in progress will keep running, but its row will disappear from this list."
    : "Clear the detected streams list?";
  if (!window.confirm(message)) return;

  await chrome.storage.local.set({ [STORAGE_KEYS.capturedPlaylists]: [] });
  void renderStreams();
});

function buildStreamRow(entry: CapturedPlaylist): HTMLLIElement {
  const frag = streamRowTemplate.content.cloneNode(true) as DocumentFragment;
  const row = frag.querySelector(".item-row") as HTMLLIElement;

  row.querySelector(".item-url")!.textContent = truncateMiddle(entry.url, 60);
  row.querySelector(".item-tab")!.textContent = entry.tabTitle || "(untitled tab)";
  row.querySelector(".item-time")!.textContent = relativeTime(entry.lastSeen);
  const badge = row.querySelector(".item-count-badge")!;
  badge.textContent = entry.count > 1 ? `×${entry.count}` : "new";

  const downloadBtn = row.querySelector(".download-btn") as HTMLButtonElement;
  const stopBtn = row.querySelector(".stop-save-btn") as HTMLButtonElement;
  const retryBtn = row.querySelector(".retry-btn") as HTMLButtonElement;
  const renameBtn = row.querySelector(".rename-btn") as HTMLButtonElement;

  downloadBtn.addEventListener("click", () => void startDownload(entry, row));
  stopBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) chrome.runtime.sendMessage({ type: "STOP_AND_SAVE", jobId }).catch(() => {});
  });
  retryBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) {
      chrome.runtime.sendMessage({ type: "RETRY_DOWNLOAD", jobId }).catch(() => {});
      setRowPhaseUi(row, "fetching-playlist");
    }
  });
  renameBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) startRenameEdit(row, jobId);
  });

  return row;
}

// ---------------------------------------------------------------------------
// Mid-download rename
// ---------------------------------------------------------------------------

function startRenameEdit(row: HTMLLIElement, jobId: string): void {
  const display = row.querySelector(".item-filename-display") as HTMLElement;
  const renameBtn = row.querySelector(".rename-btn") as HTMLButtonElement;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "rename-input";
  input.placeholder = "Enter a filename…";
  input.spellcheck = false;

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "rename-confirm-btn primary-btn";
  confirmBtn.textContent = "Save";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "rename-cancel-btn secondary-btn";
  cancelBtn.textContent = "Cancel";

  const commit = () => {
    const newName = input.value.trim();
    if (!newName) {
      exitRenameEdit(row);
      return;
    }
    chrome.runtime.sendMessage({ type: "RENAME_DOWNLOAD", jobId, newName }).catch(() => {});
    // Optimistic, non-authoritative local echo — the orchestrator applies
    // its own sanitization; DOWNLOAD_COMPLETE's history entry is the
    // eventual source of truth for the real saved filename.
    const preview = /\.mp4$/i.test(newName) ? newName : `${newName}.mp4`;
    exitRenameEdit(row, preview);
  };
  const cancel = () => exitRenameEdit(row);

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") commit();
    else if (event.key === "Escape") cancel();
  });
  confirmBtn.addEventListener("click", commit);
  cancelBtn.addEventListener("click", cancel);

  display.replaceWith(input);
  renameBtn.replaceWith(confirmBtn);
  confirmBtn.after(cancelBtn);
  input.focus();
}

/** Restores the static filename display + Rename button, discarding any open edit. */
function exitRenameEdit(row: HTMLLIElement, previewText?: string): void {
  const renameRow = row.querySelector(".item-rename-row") as HTMLElement;
  const input = renameRow.querySelector(".rename-input") as HTMLInputElement | null;
  const confirmBtn = renameRow.querySelector(".rename-confirm-btn") as HTMLButtonElement | null;
  const cancelBtn = renameRow.querySelector(".rename-cancel-btn") as HTMLButtonElement | null;
  if (!input || !confirmBtn) return; // already showing the static row

  const display = document.createElement("span");
  display.className = "item-filename-display";
  if (previewText) display.textContent = previewText;

  const renameBtn = document.createElement("button");
  renameBtn.type = "button";
  renameBtn.className = "rename-btn secondary-btn";
  renameBtn.textContent = "Rename";
  renameBtn.addEventListener("click", () => {
    const jobId = (row.querySelector(".download-btn") as HTMLButtonElement).dataset.jobId;
    if (jobId) startRenameEdit(row, jobId);
  });

  input.replaceWith(display);
  confirmBtn.replaceWith(renameBtn);
  cancelBtn?.remove();
}

async function startDownload(entry: CapturedPlaylist, row: HTMLLIElement): Promise<void> {
  const jobId = `${entry.id}-${Date.now()}`;
  urlByJobId.set(jobId, entry.url);

  const downloadBtn = row.querySelector(".download-btn") as HTMLButtonElement;
  downloadBtn.dataset.jobId = jobId;
  downloadBtn.disabled = true;

  const errorEl = row.querySelector(".item-error") as HTMLElement;
  errorEl.hidden = true;
  (row.querySelector(".retry-btn") as HTMLElement).hidden = true;

  const settings = await getSettings();

  chrome.runtime
    .sendMessage({
      type: "START_DOWNLOAD",
      jobId,
      url: entry.url,
      tabId: entry.tabId,
      tabTitle: entry.tabTitle,
      suggestedName: settings.filenameTemplate,
    })
    .catch(() => {});

  setRowPhaseUi(row, "fetching-playlist");
}

function setRowPhaseUi(
  row: HTMLLIElement,
  phase: string,
  extra?: { percent?: number; segmentsDone?: number; segmentsTotal?: number; bytesCaptured?: number },
): void {
  const progressWrap = row.querySelector(".item-progress") as HTMLElement;
  const fill = row.querySelector(".progress-fill") as HTMLElement;
  const label = row.querySelector(".progress-label") as HTMLElement;
  const stopBtn = row.querySelector(".stop-save-btn") as HTMLElement;
  const downloadBtn = row.querySelector(".download-btn") as HTMLButtonElement;

  progressWrap.hidden = false;
  stopBtn.hidden = phase !== "live-capturing";

  // Renaming only matters up until the Mux Worker has actually produced the
  // file (MUX_RESULT) — past that point it's too late for a rename to take
  // effect, so hide the control (and force-close any open edit) once the
  // row reaches muxing/saving/done. Stays available during "error" so a
  // rename-then-retry works (the orchestrator preserves it across retries).
  const renameRow = row.querySelector(".item-rename-row") as HTMLElement;
  renameRow.hidden = false;
  const renameLocked = phase === "muxing" || phase === "saving" || phase === "done";
  if (renameLocked) exitRenameEdit(row);
  const renameBtn = renameRow.querySelector(".rename-btn") as HTMLButtonElement | null;
  if (renameBtn) renameBtn.hidden = renameLocked;

  switch (phase) {
    case "fetching-playlist":
      label.textContent = "Fetching playlist…";
      fill.style.width = "10%";
      break;
    case "selecting-variant":
      label.textContent = "Selecting quality…";
      fill.style.width = "15%";
      break;
    case "fetching-segments":
      label.textContent = extra?.segmentsTotal
        ? `Fetching segments ${extra.segmentsDone ?? 0}/${extra.segmentsTotal}`
        : "Fetching segments…";
      fill.style.width = `${extra?.percent ?? 20}%`;
      break;
    case "decrypting":
      label.textContent = "Decrypting…";
      break;
    case "live-capturing":
      label.textContent = `Capturing… ${formatBytes(extra?.bytesCaptured ?? 0)}`;
      fill.style.width = "50%";
      break;
    case "muxing":
      label.textContent = "Muxing to MP4…";
      fill.style.width = `${extra?.percent ?? 85}%`;
      break;
    case "saving":
      label.textContent = "Saving…";
      fill.style.width = "95%";
      break;
    case "done": {
      const jobId = downloadBtn.dataset.jobId;
      const entry = jobId ? lastCompletedEntryByJobId.get(jobId) : undefined;
      if (entry?.status === "complete") {
        label.textContent = entry.localPath ? `Saved: ${truncateMiddle(entry.localPath, 40)}` : "Saved";
        label.title = entry.localPath ?? "";
      } else {
        label.textContent = "Done";
      }
      fill.style.width = "100%";
      downloadBtn.disabled = false;
      downloadBtn.textContent = "Download again";
      stopBtn.hidden = true;
      setTimeout(() => {
        progressWrap.hidden = true;
      }, 6000);
      void renderHistory();
      break;
    }
    case "error":
      progressWrap.hidden = true;
      downloadBtn.disabled = false;
      stopBtn.hidden = true;
      (row.querySelector(".retry-btn") as HTMLElement).hidden = false;
      break;
  }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

const historyList = document.getElementById("history-list") as HTMLUListElement;
const historyEmpty = document.getElementById("history-empty") as HTMLElement;
const historyRowTemplate = document.getElementById("history-row-template") as HTMLTemplateElement;
const clearHistoryBtn = document.getElementById("clear-history-btn") as HTMLButtonElement;

async function renderHistory(): Promise<void> {
  const result = (await chrome.storage.local.get(
    STORAGE_KEYS.downloadHistory,
  )) as Partial<StorageSchema>;
  const history = result.downloadHistory ?? [];

  historyEmpty.hidden = history.length > 0;
  clearHistoryBtn.hidden = history.length === 0;
  historyList.innerHTML = "";

  for (const entry of history) {
    historyList.appendChild(buildHistoryRow(entry));
  }
}

function buildHistoryRow(entry: DownloadHistoryEntry): HTMLLIElement {
  const frag = historyRowTemplate.content.cloneNode(true) as DocumentFragment;
  const row = frag.querySelector(".item-row") as HTMLLIElement;

  row.querySelector(".item-filename")!.textContent = entry.filename;
  row.querySelector(".item-size")!.textContent = formatBytes(entry.sizeBytes);
  row.querySelector(".item-time")!.textContent = relativeTime(entry.completedAt);
  row.querySelector(".item-source-url")!.textContent = truncateMiddle(entry.sourceUrl, 70);

  const badge = row.querySelector(".item-status-badge") as HTMLElement;
  badge.textContent = entry.status === "complete" ? "Saved" : "Failed";
  badge.classList.add(entry.status === "complete" ? "status-complete" : "status-interrupted");

  const localPathEl = row.querySelector(".item-local-path") as HTMLElement;
  const showFolderBtn = row.querySelector(".show-folder-btn") as HTMLButtonElement;
  const openFileBtn = row.querySelector(".open-file-btn") as HTMLButtonElement;
  const errorEl = row.querySelector(".item-error") as HTMLElement;

  if (entry.status === "complete") {
    if (entry.localPath) {
      localPathEl.hidden = false;
      localPathEl.textContent = entry.localPath;
      localPathEl.title = entry.localPath;
    }
    showFolderBtn.hidden = false;
    showFolderBtn.addEventListener("click", () => {
      chrome.downloads.show(entry.downloadId);
    });
    openFileBtn.hidden = false;
    openFileBtn.addEventListener("click", () => {
      chrome.downloads.open(entry.downloadId);
    });
  } else {
    errorEl.hidden = false;
    errorEl.textContent = entry.errorMessage ?? "Download failed";
  }

  return row;
}

clearHistoryBtn.addEventListener("click", async () => {
  if (!window.confirm("Clear all download history? This won't delete the saved files.")) {
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.downloadHistory]: [] });
  void renderHistory();
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const concurrencyInput = document.getElementById("setting-concurrency") as HTMLInputElement;
const filenameInput = document.getElementById("setting-filename") as HTMLInputElement;
const variantStrategySelect = document.getElementById("setting-variant-strategy") as HTMLSelectElement;
const promptSaveLocationInput = document.getElementById("setting-prompt-save-location") as HTMLInputElement;
const segmentMaxRetriesInput = document.getElementById("setting-segment-max-retries") as HTMLInputElement;
const segmentRetryBaseDelayInput = document.getElementById("setting-segment-retry-base-delay") as HTMLInputElement;
const rateLimitDefaultBackoffInput = document.getElementById("setting-ratelimit-default-backoff") as HTMLInputElement;
const rateLimitMaxBackoffInput = document.getElementById("setting-ratelimit-max-backoff") as HTMLInputElement;
const rateLimitMaxRetriesInput = document.getElementById("setting-ratelimit-max-retries") as HTMLInputElement;
const settingsSaveBtn = document.getElementById("settings-save") as HTMLButtonElement;
const settingsSavedNote = document.getElementById("settings-saved-note") as HTMLElement;

async function getSettings(): Promise<Settings> {
  const result = (await chrome.storage.local.get(STORAGE_KEYS.settings)) as Partial<StorageSchema>;
  return mergeSettings(result.settings);
}

async function renderSettings(): Promise<void> {
  const settings = await getSettings();
  concurrencyInput.value = String(settings.maxConcurrentFetches);
  filenameInput.value = settings.filenameTemplate;
  variantStrategySelect.value = settings.variantStrategy;
  promptSaveLocationInput.checked = settings.promptForSaveLocation;
  segmentMaxRetriesInput.value = String(settings.segmentMaxRetries);
  segmentRetryBaseDelayInput.value = String(settings.segmentRetryBaseDelayMs);
  rateLimitDefaultBackoffInput.value = String(settings.rateLimitDefaultBackoffMs);
  rateLimitMaxBackoffInput.value = String(settings.rateLimitMaxBackoffMs);
  rateLimitMaxRetriesInput.value = String(settings.rateLimitMaxRetries);
}

/** Parses `raw` as an integer, clamped to [min, max]; falls back to `fallback` if blank/non-finite. */
function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  return Math.max(min, Math.min(max, Number.isFinite(n) && raw.trim() !== "" ? n : fallback));
}

settingsSaveBtn.addEventListener("click", async () => {
  const settings: Settings = {
    maxConcurrentFetches: clampInt(concurrencyInput.value, 1, 32, DEFAULT_SETTINGS.maxConcurrentFetches),
    filenameTemplate: filenameInput.value.trim() || DEFAULT_SETTINGS.filenameTemplate,
    variantStrategy: variantStrategySelect.value as Settings["variantStrategy"],
    promptForSaveLocation: promptSaveLocationInput.checked,
    segmentMaxRetries: clampInt(segmentMaxRetriesInput.value, 0, 10, DEFAULT_SETTINGS.segmentMaxRetries),
    segmentRetryBaseDelayMs: clampInt(segmentRetryBaseDelayInput.value, 100, 10_000, DEFAULT_SETTINGS.segmentRetryBaseDelayMs),
    rateLimitDefaultBackoffMs: clampInt(
      rateLimitDefaultBackoffInput.value,
      500,
      60_000,
      DEFAULT_SETTINGS.rateLimitDefaultBackoffMs,
    ),
    rateLimitMaxBackoffMs: clampInt(rateLimitMaxBackoffInput.value, 1000, 300_000, DEFAULT_SETTINGS.rateLimitMaxBackoffMs),
    rateLimitMaxRetries: clampInt(rateLimitMaxRetriesInput.value, 1, 20, DEFAULT_SETTINGS.rateLimitMaxRetries),
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: settings });
  settingsSavedNote.hidden = false;
  setTimeout(() => {
    settingsSavedNote.hidden = true;
  }, 2000);
});

// ---------------------------------------------------------------------------
// Variant picker dialog
// ---------------------------------------------------------------------------

const variantDialog = document.getElementById("variant-dialog") as HTMLDialogElement;
const variantChoiceList = document.getElementById("variant-choice-list") as HTMLUListElement;
const variantDialogCancel = document.getElementById("variant-dialog-cancel") as HTMLButtonElement;

let pendingVariantJobId: string | null = null;

function showVariantPrompt(msg: PromptVariantMessage): void {
  pendingVariantJobId = msg.jobId;
  variantChoiceList.innerHTML = "";

  for (const choice of msg.choices) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.className = "variant-choice-btn";
    btn.textContent = formatVariantChoice(choice);
    btn.addEventListener("click", () => {
      chrome.runtime
        .sendMessage({ type: "SELECT_VARIANT", jobId: msg.jobId, index: choice.index })
        .catch(() => {});
      variantDialog.close();
    });
    li.appendChild(btn);
    variantChoiceList.appendChild(li);
  }

  variantDialog.showModal();
}

variantDialogCancel.addEventListener("click", () => {
  // No explicit cancel protocol on the orchestrator side in v1; closing
  // without a selection simply leaves that job waiting. Re-opening the
  // popup and picking a variant later still works since the orchestrator
  // is blocked on the SELECT_VARIANT message, not a timeout.
  variantDialog.close();
  pendingVariantJobId = null;
});

function formatVariantChoice(choice: VariantChoice): string {
  const parts = [choice.resolution ?? "unknown res", `${Math.round(choice.bandwidth / 1000)} kbps`];
  if (choice.codecs) parts.push(choice.codecs);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Runtime message handling (progress, completion, errors, prompts)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message: ExtensionMessage) => {
  switch (message.type) {
    case "CAPTURED_PLAYLISTS_UPDATED":
      void renderStreams();
      break;
    case "DOWNLOAD_PROGRESS": {
      const progress = message as DownloadProgressMessage;
      const url = urlByJobId.get(progress.jobId);
      const row = url ? rowsByUrl.get(url) : undefined;
      if (row) {
        setRowPhaseUi(row, progress.phase, progress);
        if (progress.phase === "error" && progress.message) {
          const errorEl = row.querySelector(".item-error") as HTMLElement;
          errorEl.hidden = false;
          errorEl.textContent = progress.message;
        }
      }
      break;
    }
    case "PROMPT_VARIANT":
      showVariantPrompt(message as PromptVariantMessage);
      break;
    case "DOWNLOAD_COMPLETE": {
      const entry = (message as { entry?: DownloadHistoryEntry }).entry;
      if (entry) lastCompletedEntryByJobId.set(message.jobId, entry);
      void renderHistory();
      break;
    }
    case "DOWNLOAD_ERROR": {
      const url = urlByJobId.get(message.jobId);
      const row = url ? rowsByUrl.get(url) : undefined;
      if (row) {
        const errorEl = row.querySelector(".item-error") as HTMLElement;
        errorEl.hidden = false;
        errorEl.textContent =
          message.segmentIndex !== undefined
            ? `${message.message}`
            : message.message;
      }
      break;
    }
  }
  return false;
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function truncateMiddle(str: string, max: number): string {
  if (str.length <= max) return str;
  const half = Math.floor((max - 3) / 2);
  return `${str.slice(0, half)}...${str.slice(str.length - half)}`;
}

function relativeTime(epochMs: number): string {
  const diffSec = Math.round((Date.now() - epochMs) / 1000);
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

void renderStreams();
void renderSettings();
