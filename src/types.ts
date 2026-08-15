/**
 * Shared type definitions used across background, popup, offscreen, and
 * worker contexts. Keep this file dependency-free (no chrome.* calls) so it
 * can be imported anywhere without side effects.
 */

// ---------------------------------------------------------------------------
// Captured playlists (§6.1)
// ---------------------------------------------------------------------------

export interface CapturedPlaylist {
  id: string; // requestId-timestamp
  url: string;
  tabId: number;
  tabTitle: string;
  tabUrl: string;
  firstSeen: number; // epoch ms
  lastSeen: number;
  count: number; // times re-requested
}

// ---------------------------------------------------------------------------
// Download history (§7)
// ---------------------------------------------------------------------------

export interface DownloadHistoryEntry {
  id: string;
  filename: string;
  sourceUrl: string;
  sizeBytes: number;
  completedAt: number;
  durationMs: number;
  /**
   * The chrome.downloads download id, so the popup can call
   * chrome.downloads.show()/open() to reveal or open the actual file —
   * this is how "where did it save?" gets answered concretely rather than
   * just trusting the download call didn't throw.
   */
  downloadId: number;
  /**
   * Full local filesystem path, populated once chrome.downloads reports
   * the download as complete (via chrome.downloads.search()). Absent if
   * the download is still in progress or the path couldn't be read.
   */
  localPath?: string;
  /** Populated once we know the true outcome (see background.ts's chrome.downloads.onChanged listener) rather than assuming success as soon as chrome.downloads.download() resolves. */
  status: "complete" | "interrupted";
  /** Present when status is "interrupted" (includes user cancellation of a Save As prompt). */
  errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Settings (§7)
// ---------------------------------------------------------------------------

export type VariantStrategy = "highest-bandwidth" | "prompt-user";

export interface Settings {
  maxConcurrentFetches: number;
  filenameTemplate: string;
  variantStrategy: VariantStrategy;
  /**
   * When true, chrome.downloads.download() is called with saveAs: true,
   * so the browser's native "Save As" dialog appears for every download
   * instead of silently saving to the default Downloads folder.
   */
  promptForSaveLocation: boolean;
  /** Retry attempts for a genuine segment/playlist fetch failure (non-429). */
  segmentMaxRetries: number;
  /** Starting backoff delay (ms) for a genuine fetch failure; doubles per attempt. */
  segmentRetryBaseDelayMs: number;
  /** Fallback backoff (ms) on HTTP 429 when the server sends no Retry-After header. */
  rateLimitDefaultBackoffMs: number;
  /** Upper cap (ms) on any single rate-limit wait, even from a large Retry-After value. */
  rateLimitMaxBackoffMs: number;
  /** Retry budget for HTTP 429 specifically — more generous than segmentMaxRetries, since 429 is recoverable rather than a real failure. */
  rateLimitMaxRetries: number;
}

export const DEFAULT_SETTINGS: Settings = {
  maxConcurrentFetches: 6,
  filenameTemplate: "{tabTitle}-{timestamp}.mp4",
  variantStrategy: "highest-bandwidth",
  promptForSaveLocation: false,
  segmentMaxRetries: 3,
  segmentRetryBaseDelayMs: 500,
  rateLimitDefaultBackoffMs: 2000,
  rateLimitMaxBackoffMs: 30_000,
  rateLimitMaxRetries: 8,
};

/**
 * Merges stored settings over the defaults so newly-added Settings fields
 * are filled in for existing users whose stored object predates them —
 * chrome.storage.local holds the whole Settings object as one blob, and a
 * partial/stale one would otherwise leave new fields undefined.
 */
export function mergeSettings(stored: Partial<Settings> | undefined | null): Settings {
  return { ...DEFAULT_SETTINGS, ...stored };
}

// ---------------------------------------------------------------------------
// chrome.storage.local root shape (§7)
// ---------------------------------------------------------------------------

export interface StorageSchema {
  capturedPlaylists: CapturedPlaylist[];
  downloadHistory: DownloadHistoryEntry[];
  settings: Settings;
}

export const STORAGE_KEYS = {
  capturedPlaylists: "capturedPlaylists",
  downloadHistory: "downloadHistory",
  settings: "settings",
} as const;

export const MAX_CAPTURED_PLAYLISTS = 200;

// ---------------------------------------------------------------------------
// HLS parsing types (§8)
// ---------------------------------------------------------------------------

export type EncryptionMethod = "NONE" | "AES-128";

export interface KeyInfo {
  method: EncryptionMethod;
  uri?: string;
  iv?: string; // hex, as it appears in the playlist (0x-prefixed)
}

export interface ByteRange {
  length: number;
  offset?: number; // if omitted, continues from end of previous range on same URI
}

export interface MediaSegment {
  uri: string; // resolved, absolute
  duration: number; // seconds, from #EXTINF
  sequenceNumber: number; // media sequence number (for AES IV fallback)
  byteRange?: ByteRange;
  key?: KeyInfo; // encryption in effect for this segment (NONE = unencrypted)
  discontinuity: boolean; // true if #EXT-X-DISCONTINUITY preceded this segment
  mapUri?: string; // resolved #EXT-X-MAP URI, if applicable (fMP4 init segment)
}

export interface VariantStream {
  uri: string; // resolved, absolute
  bandwidth: number;
  resolution?: { width: number; height: number };
  codecs?: string;
}

export interface MasterPlaylist {
  type: "master";
  variants: VariantStream[];
}

export interface MediaPlaylist {
  type: "media";
  targetDuration: number; // seconds, from #EXT-X-TARGETDURATION
  segments: MediaSegment[];
  isLive: boolean; // true if #EXT-X-ENDLIST is absent
  mediaSequenceStart: number; // from #EXT-X-MEDIA-SEQUENCE, default 0
}

export type ParsedPlaylist = MasterPlaylist | MediaPlaylist;

// ---------------------------------------------------------------------------
// Codec support gating (§8)
// ---------------------------------------------------------------------------

/** Codec fourcc/prefixes we can remux without re-encoding in v1. */
export const SUPPORTED_CODEC_PREFIXES = [
  "avc1", // H.264
  "mp4a", // AAC / MP3-in-MP4
  "mp3",
] as const;

// ---------------------------------------------------------------------------
// Messaging protocol (background <-> popup <-> offscreen <-> mux worker)
// ---------------------------------------------------------------------------

export type DownloadPhase =
  | "fetching-playlist"
  | "selecting-variant"
  | "fetching-segments"
  | "decrypting"
  | "muxing"
  | "saving"
  | "done"
  | "error"
  | "live-capturing"; // ongoing live capture, awaiting Stop & Save

export interface DownloadProgressMessage {
  type: "DOWNLOAD_PROGRESS";
  jobId: string;
  phase: DownloadPhase;
  percent?: number; // 0-100, omitted for indeterminate phases
  segmentsDone?: number;
  segmentsTotal?: number;
  bytesCaptured?: number; // used for live capture running counter
  message?: string; // human-readable detail, esp. for "error"
}

export interface StartDownloadMessage {
  type: "START_DOWNLOAD";
  jobId: string;
  url: string;
  tabId: number;
  tabTitle: string;
  suggestedName?: string;
}

export interface StopAndSaveMessage {
  type: "STOP_AND_SAVE";
  jobId: string;
}

export interface RetryDownloadMessage {
  type: "RETRY_DOWNLOAD";
  jobId: string;
}

export interface VariantChoice {
  index: number;
  bandwidth: number;
  resolution?: string;
  codecs?: string;
}

export interface PromptVariantMessage {
  type: "PROMPT_VARIANT";
  jobId: string;
  choices: VariantChoice[];
}

export interface SelectVariantMessage {
  type: "SELECT_VARIANT";
  jobId: string;
  index: number;
}

export interface RenameDownloadMessage {
  type: "RENAME_DOWNLOAD";
  jobId: string;
  /** Literal filename text as typed by the user — not a template, see lib/filename.ts's sanitizeUserFilename. */
  newName: string;
}

export interface DownloadCompleteMessage {
  type: "DOWNLOAD_COMPLETE";
  jobId: string;
  entry: DownloadHistoryEntry;
}

export interface DownloadErrorMessage {
  type: "DOWNLOAD_ERROR";
  jobId: string;
  message: string;
  segmentIndex?: number;
}

// ---------------------------------------------------------------------------
// Offscreen -> background request/response messages.
//
// Offscreen documents ONLY have access to chrome.runtime — not
// chrome.storage, chrome.downloads, or chrome.tabs (Chrome deliberately
// restricts offscreen document API access; see
// https://developer.chrome.com/docs/extensions/reference/api/offscreen).
// The orchestrator therefore can't call chrome.storage.local or
// chrome.downloads.download() itself; it sends these request messages to
// the background service worker (which has full API access) and awaits
// the response via chrome.runtime.sendMessage's returned Promise.
// ---------------------------------------------------------------------------

export interface GetSettingsRequestMessage {
  type: "GET_SETTINGS_REQUEST";
}

export interface SaveFileRequestMessage {
  type: "SAVE_FILE_REQUEST";
  jobId: string;
  /**
   * A blob: object URL created in the offscreen document (which has DOM/Blob
   * access via the "BLOBS" offscreen reason). blob: URLs are scoped to the
   * extension's origin (chrome-extension://<id>), which the offscreen
   * document and the background service worker share, so the background
   * service worker CAN resolve a blob URL it didn't create itself — this is
   * the documented pattern for MV3 extensions saving generated files, since
   * service workers can't call URL.createObjectURL() and offscreen
   * documents can't call chrome.downloads.download().
   */
  blobUrl: string;
  filename: string;
  sizeBytes: number;
  sourceUrl: string;
  durationMs: number;
}

export interface SaveFileResponse {
  ok: boolean;
  message?: string;
  entry?: DownloadHistoryEntry;
}

export type ExtensionMessage =
  | StartDownloadMessage
  | StopAndSaveMessage
  | RetryDownloadMessage
  | DownloadProgressMessage
  | PromptVariantMessage
  | SelectVariantMessage
  | RenameDownloadMessage
  | DownloadCompleteMessage
  | DownloadErrorMessage
  | GetSettingsRequestMessage
  | SaveFileRequestMessage
  | { type: "CAPTURED_PLAYLISTS_UPDATED" }
  | { type: "ENSURE_OFFSCREEN" };


// ---------------------------------------------------------------------------
// Mux Worker protocol (offscreen <-> dedicated worker)
// ---------------------------------------------------------------------------

export interface MuxInitMessage {
  type: "MUX_INIT";
  jobId: string;
  /** true if segments are fMP4 (.m4s + #EXT-X-MAP init); false for MPEG-TS */
  isFmp4: boolean;
}

export interface MuxSegmentMessage {
  type: "MUX_SEGMENT";
  jobId: string;
  sequenceNumber: number;
  buffer: ArrayBuffer;
  isInitSegment?: boolean; // true for the #EXT-X-MAP init segment, sent once
}

export interface MuxFinalizeMessage {
  type: "MUX_FINALIZE";
  jobId: string;
}

export interface MuxAbortMessage {
  type: "MUX_ABORT";
  jobId: string;
}

export type MuxWorkerInboundMessage =
  | MuxInitMessage
  | MuxSegmentMessage
  | MuxFinalizeMessage
  | MuxAbortMessage;

export interface MuxProgressMessage {
  type: "MUX_PROGRESS";
  jobId: string;
  percent?: number;
}

export interface MuxResultMessage {
  type: "MUX_RESULT";
  jobId: string;
  resultBlob: Blob;
  sizeBytes: number;
  /**
   * Name of the OPFS file resultBlob is backed by. The Mux Worker
   * deliberately does NOT delete this file itself on success — the
   * orchestrator owns its lifetime from here on, deleting it only once the
   * real save outcome (via chrome.downloads) is known. See saveResult in
   * offscreen/orchestrator.ts.
   */
  outputFileName: string;
}

export interface MuxErrorMessage {
  type: "MUX_ERROR";
  jobId: string;
  message: string;
}

export type MuxWorkerOutboundMessage =
  | MuxProgressMessage
  | MuxResultMessage
  | MuxErrorMessage;
