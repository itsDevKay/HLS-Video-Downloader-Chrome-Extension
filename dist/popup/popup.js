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

// src/popup/popup.ts
var tabButtons = document.querySelectorAll(".tab-btn");
var tabPanels = document.querySelectorAll(".tab-panel");
tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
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
var streamsList = document.getElementById("streams-list");
var streamsEmpty = document.getElementById("streams-empty");
var streamRowTemplate = document.getElementById("stream-row-template");
var clearStreamsBtn = document.getElementById("clear-streams-btn");
var rowsByUrl = /* @__PURE__ */ new Map();
var urlByJobId = /* @__PURE__ */ new Map();
var lastCompletedEntryByJobId = /* @__PURE__ */ new Map();
async function renderStreams() {
  const result = await chrome.storage.local.get(
    STORAGE_KEYS.capturedPlaylists
  );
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
  const message = hasActiveDownload ? "Clear the detected streams list? Any download in progress will keep running, but its row will disappear from this list." : "Clear the detected streams list?";
  if (!window.confirm(message)) return;
  await chrome.storage.local.set({ [STORAGE_KEYS.capturedPlaylists]: [] });
  void renderStreams();
});
function buildStreamRow(entry) {
  const frag = streamRowTemplate.content.cloneNode(true);
  const row = frag.querySelector(".item-row");
  row.querySelector(".item-url").textContent = truncateMiddle(entry.url, 60);
  row.querySelector(".item-tab").textContent = entry.tabTitle || "(untitled tab)";
  row.querySelector(".item-time").textContent = relativeTime(entry.lastSeen);
  const badge = row.querySelector(".item-count-badge");
  badge.textContent = entry.count > 1 ? `\xD7${entry.count}` : "new";
  const downloadBtn = row.querySelector(".download-btn");
  const stopBtn = row.querySelector(".stop-save-btn");
  const retryBtn = row.querySelector(".retry-btn");
  const renameBtn = row.querySelector(".rename-btn");
  downloadBtn.addEventListener("click", () => void startDownload(entry, row));
  stopBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) chrome.runtime.sendMessage({ type: "STOP_AND_SAVE", jobId }).catch(() => {
    });
  });
  retryBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) {
      chrome.runtime.sendMessage({ type: "RETRY_DOWNLOAD", jobId }).catch(() => {
      });
      setRowPhaseUi(row, "fetching-playlist");
    }
  });
  renameBtn.addEventListener("click", () => {
    const jobId = downloadBtn.dataset.jobId;
    if (jobId) startRenameEdit(row, jobId);
  });
  return row;
}
function startRenameEdit(row, jobId) {
  const display = row.querySelector(".item-filename-display");
  const renameBtn = row.querySelector(".rename-btn");
  const input = document.createElement("input");
  input.type = "text";
  input.className = "rename-input";
  input.placeholder = "Enter a filename\u2026";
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
    chrome.runtime.sendMessage({ type: "RENAME_DOWNLOAD", jobId, newName }).catch(() => {
    });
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
function exitRenameEdit(row, previewText) {
  const renameRow = row.querySelector(".item-rename-row");
  const input = renameRow.querySelector(".rename-input");
  const confirmBtn = renameRow.querySelector(".rename-confirm-btn");
  const cancelBtn = renameRow.querySelector(".rename-cancel-btn");
  if (!input || !confirmBtn) return;
  const display = document.createElement("span");
  display.className = "item-filename-display";
  if (previewText) display.textContent = previewText;
  const renameBtn = document.createElement("button");
  renameBtn.type = "button";
  renameBtn.className = "rename-btn secondary-btn";
  renameBtn.textContent = "Rename";
  renameBtn.addEventListener("click", () => {
    const jobId = row.querySelector(".download-btn").dataset.jobId;
    if (jobId) startRenameEdit(row, jobId);
  });
  input.replaceWith(display);
  confirmBtn.replaceWith(renameBtn);
  cancelBtn?.remove();
}
async function startDownload(entry, row) {
  const jobId = `${entry.id}-${Date.now()}`;
  urlByJobId.set(jobId, entry.url);
  const downloadBtn = row.querySelector(".download-btn");
  downloadBtn.dataset.jobId = jobId;
  downloadBtn.disabled = true;
  const errorEl = row.querySelector(".item-error");
  errorEl.hidden = true;
  row.querySelector(".retry-btn").hidden = true;
  const settings = await getSettings();
  chrome.runtime.sendMessage({
    type: "START_DOWNLOAD",
    jobId,
    url: entry.url,
    tabId: entry.tabId,
    tabTitle: entry.tabTitle,
    suggestedName: settings.filenameTemplate
  }).catch(() => {
  });
  setRowPhaseUi(row, "fetching-playlist");
}
function setRowPhaseUi(row, phase, extra) {
  const progressWrap = row.querySelector(".item-progress");
  const fill = row.querySelector(".progress-fill");
  const label = row.querySelector(".progress-label");
  const stopBtn = row.querySelector(".stop-save-btn");
  const downloadBtn = row.querySelector(".download-btn");
  progressWrap.hidden = false;
  stopBtn.hidden = phase !== "live-capturing";
  const renameRow = row.querySelector(".item-rename-row");
  renameRow.hidden = false;
  const renameLocked = phase === "muxing" || phase === "saving" || phase === "done";
  if (renameLocked) exitRenameEdit(row);
  const renameBtn = renameRow.querySelector(".rename-btn");
  if (renameBtn) renameBtn.hidden = renameLocked;
  switch (phase) {
    case "fetching-playlist":
      label.textContent = "Fetching playlist\u2026";
      fill.style.width = "10%";
      break;
    case "selecting-variant":
      label.textContent = "Selecting quality\u2026";
      fill.style.width = "15%";
      break;
    case "fetching-segments":
      label.textContent = extra?.segmentsTotal ? `Fetching segments ${extra.segmentsDone ?? 0}/${extra.segmentsTotal}` : "Fetching segments\u2026";
      fill.style.width = `${extra?.percent ?? 20}%`;
      break;
    case "decrypting":
      label.textContent = "Decrypting\u2026";
      break;
    case "live-capturing":
      label.textContent = `Capturing\u2026 ${formatBytes(extra?.bytesCaptured ?? 0)}`;
      fill.style.width = "50%";
      break;
    case "muxing":
      label.textContent = "Muxing to MP4\u2026";
      fill.style.width = `${extra?.percent ?? 85}%`;
      break;
    case "saving":
      label.textContent = "Saving\u2026";
      fill.style.width = "95%";
      break;
    case "done": {
      const jobId = downloadBtn.dataset.jobId;
      const entry = jobId ? lastCompletedEntryByJobId.get(jobId) : void 0;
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
      }, 6e3);
      void renderHistory();
      break;
    }
    case "error":
      progressWrap.hidden = true;
      downloadBtn.disabled = false;
      stopBtn.hidden = true;
      row.querySelector(".retry-btn").hidden = false;
      break;
  }
}
var historyList = document.getElementById("history-list");
var historyEmpty = document.getElementById("history-empty");
var historyRowTemplate = document.getElementById("history-row-template");
var clearHistoryBtn = document.getElementById("clear-history-btn");
async function renderHistory() {
  const result = await chrome.storage.local.get(
    STORAGE_KEYS.downloadHistory
  );
  const history = result.downloadHistory ?? [];
  historyEmpty.hidden = history.length > 0;
  clearHistoryBtn.hidden = history.length === 0;
  historyList.innerHTML = "";
  for (const entry of history) {
    historyList.appendChild(buildHistoryRow(entry));
  }
}
function buildHistoryRow(entry) {
  const frag = historyRowTemplate.content.cloneNode(true);
  const row = frag.querySelector(".item-row");
  row.querySelector(".item-filename").textContent = entry.filename;
  row.querySelector(".item-size").textContent = formatBytes(entry.sizeBytes);
  row.querySelector(".item-time").textContent = relativeTime(entry.completedAt);
  row.querySelector(".item-source-url").textContent = truncateMiddle(entry.sourceUrl, 70);
  const badge = row.querySelector(".item-status-badge");
  badge.textContent = entry.status === "complete" ? "Saved" : "Failed";
  badge.classList.add(entry.status === "complete" ? "status-complete" : "status-interrupted");
  const localPathEl = row.querySelector(".item-local-path");
  const showFolderBtn = row.querySelector(".show-folder-btn");
  const openFileBtn = row.querySelector(".open-file-btn");
  const errorEl = row.querySelector(".item-error");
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
var concurrencyInput = document.getElementById("setting-concurrency");
var filenameInput = document.getElementById("setting-filename");
var variantStrategySelect = document.getElementById("setting-variant-strategy");
var promptSaveLocationInput = document.getElementById("setting-prompt-save-location");
var segmentMaxRetriesInput = document.getElementById("setting-segment-max-retries");
var segmentRetryBaseDelayInput = document.getElementById("setting-segment-retry-base-delay");
var rateLimitDefaultBackoffInput = document.getElementById("setting-ratelimit-default-backoff");
var rateLimitMaxBackoffInput = document.getElementById("setting-ratelimit-max-backoff");
var rateLimitMaxRetriesInput = document.getElementById("setting-ratelimit-max-retries");
var settingsSaveBtn = document.getElementById("settings-save");
var settingsSavedNote = document.getElementById("settings-saved-note");
async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.settings);
  return mergeSettings(result.settings);
}
async function renderSettings() {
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
function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  return Math.max(min, Math.min(max, Number.isFinite(n) && raw.trim() !== "" ? n : fallback));
}
settingsSaveBtn.addEventListener("click", async () => {
  const settings = {
    maxConcurrentFetches: clampInt(concurrencyInput.value, 1, 32, DEFAULT_SETTINGS.maxConcurrentFetches),
    filenameTemplate: filenameInput.value.trim() || DEFAULT_SETTINGS.filenameTemplate,
    variantStrategy: variantStrategySelect.value,
    promptForSaveLocation: promptSaveLocationInput.checked,
    segmentMaxRetries: clampInt(segmentMaxRetriesInput.value, 0, 10, DEFAULT_SETTINGS.segmentMaxRetries),
    segmentRetryBaseDelayMs: clampInt(segmentRetryBaseDelayInput.value, 100, 1e4, DEFAULT_SETTINGS.segmentRetryBaseDelayMs),
    rateLimitDefaultBackoffMs: clampInt(
      rateLimitDefaultBackoffInput.value,
      500,
      6e4,
      DEFAULT_SETTINGS.rateLimitDefaultBackoffMs
    ),
    rateLimitMaxBackoffMs: clampInt(rateLimitMaxBackoffInput.value, 1e3, 3e5, DEFAULT_SETTINGS.rateLimitMaxBackoffMs),
    rateLimitMaxRetries: clampInt(rateLimitMaxRetriesInput.value, 1, 20, DEFAULT_SETTINGS.rateLimitMaxRetries)
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: settings });
  settingsSavedNote.hidden = false;
  setTimeout(() => {
    settingsSavedNote.hidden = true;
  }, 2e3);
});
var variantDialog = document.getElementById("variant-dialog");
var variantChoiceList = document.getElementById("variant-choice-list");
var variantDialogCancel = document.getElementById("variant-dialog-cancel");
var pendingVariantJobId = null;
function showVariantPrompt(msg) {
  pendingVariantJobId = msg.jobId;
  variantChoiceList.innerHTML = "";
  for (const choice of msg.choices) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.className = "variant-choice-btn";
    btn.textContent = formatVariantChoice(choice);
    btn.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "SELECT_VARIANT", jobId: msg.jobId, index: choice.index }).catch(() => {
      });
      variantDialog.close();
    });
    li.appendChild(btn);
    variantChoiceList.appendChild(li);
  }
  variantDialog.showModal();
}
variantDialogCancel.addEventListener("click", () => {
  variantDialog.close();
  pendingVariantJobId = null;
});
function formatVariantChoice(choice) {
  const parts = [choice.resolution ?? "unknown res", `${Math.round(choice.bandwidth / 1e3)} kbps`];
  if (choice.codecs) parts.push(choice.codecs);
  return parts.join(" \xB7 ");
}
chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case "CAPTURED_PLAYLISTS_UPDATED":
      void renderStreams();
      break;
    case "DOWNLOAD_PROGRESS": {
      const progress = message;
      const url = urlByJobId.get(progress.jobId);
      const row = url ? rowsByUrl.get(url) : void 0;
      if (row) {
        setRowPhaseUi(row, progress.phase, progress);
        if (progress.phase === "error" && progress.message) {
          const errorEl = row.querySelector(".item-error");
          errorEl.hidden = false;
          errorEl.textContent = progress.message;
        }
      }
      break;
    }
    case "PROMPT_VARIANT":
      showVariantPrompt(message);
      break;
    case "DOWNLOAD_COMPLETE": {
      const entry = message.entry;
      if (entry) lastCompletedEntryByJobId.set(message.jobId, entry);
      void renderHistory();
      break;
    }
    case "DOWNLOAD_ERROR": {
      const url = urlByJobId.get(message.jobId);
      const row = url ? rowsByUrl.get(url) : void 0;
      if (row) {
        const errorEl = row.querySelector(".item-error");
        errorEl.hidden = false;
        errorEl.textContent = message.segmentIndex !== void 0 ? `${message.message}` : message.message;
      }
      break;
    }
  }
  return false;
});
function truncateMiddle(str, max) {
  if (str.length <= max) return str;
  const half = Math.floor((max - 3) / 2);
  return `${str.slice(0, half)}...${str.slice(str.length - half)}`;
}
function relativeTime(epochMs) {
  const diffSec = Math.round((Date.now() - epochMs) / 1e3);
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}
function formatBytes(bytes) {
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
void renderStreams();
void renderSettings();
//# sourceMappingURL=popup.js.map
