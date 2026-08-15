/**
 * Download Orchestrator (spec §6.3). Runs inside the offscreen document.
 *
 * Owns the full pipeline for a download job:
 *   fetch playlist -> (select variant) -> fetch segments (bounded
 *   concurrency, retries) -> decrypt (AES-128) -> stream to Mux Worker ->
 *   receive final MP4 -> hand off to the background service worker to save.
 *
 * IMPORTANT: offscreen documents only have access to chrome.runtime — not
 * chrome.storage, chrome.downloads, or chrome.tabs (Chrome deliberately
 * restricts offscreen document API access). Settings reads and the final
 * save-to-disk therefore go through GET_SETTINGS_REQUEST / SAVE_FILE_REQUEST
 * messages to the background service worker (see background.ts), not direct
 * chrome.storage/chrome.downloads calls. See the comment on
 * SaveFileRequestMessage in types.ts for why a blob: URL created here is
 * still resolvable by the background service worker.
 *
 * One Mux Worker per job (spec §6.4 — recycle/terminate between jobs).
 */

import {
  HlsParseError,
  isSupportedCodecString,
  parsePlaylist,
  selectHighestBandwidthVariant,
} from "../lib/hls-parser";
import { KeyCache, decryptSegment } from "../lib/aes128";
import { renderFilename, sanitizeUserFilename } from "../lib/filename";
import type {
  DownloadPhase,
  ExtensionMessage,
  MediaPlaylist,
  MediaSegment,
  SaveFileResponse,
  Settings,
  StartDownloadMessage,
  VariantChoice,
} from "../types";
import { mergeSettings } from "../types";

const PROGRESS_THROTTLE_MS = 250;

// ---------------------------------------------------------------------------
// Job state
// ---------------------------------------------------------------------------

interface Job {
  id: string;
  originUrl: string; // as captured (may be master or media playlist)
  tabId: number;
  tabTitle: string;
  suggestedName?: string;
  /** Literal filename override from a mid-download RENAME_DOWNLOAD, already sanitized/`.mp4`-suffixed. Takes priority over suggestedName/filenameTemplate. */
  renamedTo?: string;
  settings: Settings;

  muxWorker: Worker | null;
  keyCache: KeyCache;

  aborted: boolean;
  stopRequested: boolean; // live capture "Stop & Save"
  liveTimer: ReturnType<typeof setTimeout> | null;

  isFmp4: boolean;
  initSegmentSent: boolean;

  segmentsDone: number;
  segmentsTotal: number;
  bytesCaptured: number;
  lastKnownSequence: number; // for live polling, highest sequence already queued

  /**
   * Shared rate-limit cooldown (epoch ms; 0 = not limited). Every fetch for
   * this job checks/updates this before firing, so one HTTP 429 throttles
   * the job's whole aggregate request rate rather than just one request's
   * own retry loop. See fetchResponseWithRetry.
   */
  rateLimitedUntil: number;

  startedAt: number;
  lastProgressPostAt: number;

  variantChoiceResolver: ((index: number) => void) | null;
  mediaPlaylistUrl: string; // resolved URL of the media playlist actually being read
}

const jobs = new Map<string, Job>();
// Original START_DOWNLOAD params, kept for RETRY_DOWNLOAD (v1: retry-from-start).
const jobParams = new Map<string, StartDownloadMessage>();
// Rename overrides, keyed by jobId, kept separate from jobParams (which
// holds the original *template* StartDownloadMessage) so a rename survives
// a RETRY_DOWNLOAD replay without corrupting that template's contract.
const renames = new Map<string, string>();

// ---------------------------------------------------------------------------
// Message entry point
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message: ExtensionMessage) => {
  switch (message.type) {
    case "START_DOWNLOAD":
      jobParams.set(message.jobId, message);
      void startJob(message);
      break;
    case "RETRY_DOWNLOAD": {
      const params = jobParams.get(message.jobId);
      if (params) void startJob(params);
      break;
    }
    case "STOP_AND_SAVE": {
      const job = jobs.get(message.jobId);
      if (job) job.stopRequested = true;
      break;
    }
    case "SELECT_VARIANT": {
      const job = jobs.get(message.jobId);
      job?.variantChoiceResolver?.(message.index);
      break;
    }
    case "RENAME_DOWNLOAD": {
      const sanitized = sanitizeUserFilename(message.newName);
      renames.set(message.jobId, sanitized);
      const job = jobs.get(message.jobId);
      if (job) job.renamedTo = sanitized;
      break;
    }
  }
  return false;
});

// ---------------------------------------------------------------------------
// Job lifecycle
// ---------------------------------------------------------------------------

async function startJob(params: StartDownloadMessage): Promise<void> {
  const settings = await getSettings();

  const job: Job = {
    id: params.jobId,
    originUrl: params.url,
    tabId: params.tabId,
    tabTitle: params.tabTitle,
    suggestedName: params.suggestedName,
    settings,
    muxWorker: null,
    keyCache: new KeyCache(),
    aborted: false,
    stopRequested: false,
    liveTimer: null,
    isFmp4: false,
    initSegmentSent: false,
    segmentsDone: 0,
    segmentsTotal: 0,
    bytesCaptured: 0,
    lastKnownSequence: -1,
    rateLimitedUntil: 0,
    startedAt: Date.now(),
    lastProgressPostAt: 0,
    variantChoiceResolver: null,
    mediaPlaylistUrl: params.url,
  };
  // A rename made before or during a prior failed attempt (RETRY_DOWNLOAD
  // replays the original params under the same jobId) should still apply.
  const previousRename = renames.get(job.id);
  if (previousRename) job.renamedTo = previousRename;
  jobs.set(job.id, job);

  try {
    await runJob(job);
  } catch (err) {
    reportError(job, err instanceof Error ? err.message : String(err));
    finishJob(job);
  }
}

function finishJob(job: Job): void {
  if (job.liveTimer) clearTimeout(job.liveTimer);
  try {
    job.muxWorker?.postMessage({ type: "MUX_ABORT", jobId: job.id });
    job.muxWorker?.terminate();
  } catch {
    /* already gone */
  }
  jobs.delete(job.id);
  renames.delete(job.id);

  if (jobs.size === 0) {
    chrome.runtime.sendMessage({ type: "OFFSCREEN_IDLE" }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Main pipeline
// ---------------------------------------------------------------------------

async function runJob(job: Job): Promise<void> {
  reportProgress(job, "fetching-playlist", { percent: undefined });

  const topText = await fetchText(job, job.originUrl);
  const topParsed = parsePlaylist(topText, job.originUrl);

  let media: MediaPlaylist;

  if (topParsed.type === "master") {
    reportProgress(job, "selecting-variant", {});

    const supported = topParsed.variants.filter((v) => isSupportedCodecString(v.codecs));
    if (supported.length === 0) {
      reportError(job, "No supported video/audio track found");
      finishJob(job);
      return;
    }

    let chosenUrl: string;
    if (job.settings.variantStrategy === "prompt-user") {
      const choices: VariantChoice[] = supported.map((v, index) => ({
        index,
        bandwidth: v.bandwidth,
        resolution: v.resolution ? `${v.resolution.width}x${v.resolution.height}` : undefined,
        codecs: v.codecs,
      }));
      const chosenIndex = await promptVariant(job, choices);
      chosenUrl = supported[chosenIndex]?.uri ?? supported[0]!.uri;
    } else {
      const best = selectHighestBandwidthVariant({ type: "master", variants: supported });
      if (!best) {
        reportError(job, "No supported video/audio track found");
        finishJob(job);
        return;
      }
      chosenUrl = best.uri;
    }

    job.mediaPlaylistUrl = chosenUrl;
    const mediaText = await fetchText(job, chosenUrl);
    const mediaParsed = parsePlaylist(mediaText, chosenUrl);
    if (mediaParsed.type !== "media") {
      reportError(job, "Selected variant did not resolve to a media playlist");
      finishJob(job);
      return;
    }
    media = mediaParsed;
  } else {
    media = topParsed;
  }

  if (media.segments.length === 0 && media.isLive) {
    // Empty live playlist on first read is unusual but not fatal — fall
    // through to the live-capture loop, which will pick up segments as
    // they appear.
  } else if (media.segments.length === 0) {
    reportError(job, "Playlist contains no segments");
    finishJob(job);
    return;
  }

  const firstCodecCheck = media.segments[0];
  void firstCodecCheck; // media-playlist-level CODECS isn't standard; nothing further to gate on here

  job.isFmp4 = media.segments.some((s) => !!s.mapUri);
  job.muxWorker = createMuxWorker(job);
  job.muxWorker.postMessage({ type: "MUX_INIT", jobId: job.id, isFmp4: job.isFmp4 });

  if (!media.isLive) {
    job.segmentsTotal = media.segments.length;
    await downloadVodSegments(job, media.segments);
    if (job.aborted) return;
    finalizeMux(job);
    return;
  }

  // Live playlist: poll + buffer until the user clicks Stop & Save.
  reportProgress(job, "live-capturing", { bytesCaptured: 0 });
  await liveCaptureLoop(job, media);
}

// ---------------------------------------------------------------------------
// VOD segment download (bounded concurrency, ordered hand-off to mux worker)
// ---------------------------------------------------------------------------

async function downloadVodSegments(job: Job, segments: MediaSegment[]): Promise<void> {
  reportProgress(job, "fetching-segments", { segmentsDone: 0, segmentsTotal: segments.length });

  await sendInitSegmentIfNeeded(job, segments);

  const concurrency = Math.max(1, job.settings.maxConcurrentFetches);
  let nextToDispatch = 0;
  let nextToSend = 0;
  const ready = new Map<number, ArrayBuffer>();
  const failureRef: { value: { index: number; message: string } | null } = { value: null };
  let inFlight = 0;

  await new Promise<void>((resolve) => {
    const maybeDispatch = () => {
      if (failureRef.value || job.aborted) {
        resolve();
        return;
      }
      while (inFlight < concurrency && nextToDispatch < segments.length && !failureRef.value) {
        const index = nextToDispatch++;
        inFlight++;
        fetchAndDecryptSegment(job, segments[index]!, index)
          .then((buf) => {
            ready.set(index, buf);
            drain();
          })
          .catch((err: Error) => {
            failureRef.value = { index, message: err.message };
          })
          .finally(() => {
            inFlight--;
            if (failureRef.value && inFlight === 0) {
              resolve();
              return;
            }
            maybeDispatch();
          });
      }
      if (nextToDispatch >= segments.length && inFlight === 0 && !failureRef.value) {
        resolve();
      }
    };

    const drain = () => {
      while (ready.has(nextToSend)) {
        const buf = ready.get(nextToSend)!;
        ready.delete(nextToSend);
        job.muxWorker!.postMessage({ type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: segments[nextToSend]!.sequenceNumber, buffer: buf }, [buf]);
        nextToSend++;
        job.segmentsDone = nextToSend;
        throttledProgress(job, "fetching-segments", {
          segmentsDone: nextToSend,
          segmentsTotal: segments.length,
          percent: Math.round((nextToSend / segments.length) * 100),
        });
      }
      maybeDispatch();
    };

    maybeDispatch();
  });

  const failure = failureRef.value;
  if (failure) {
    reportError(job, `Segment fetch failed at index ${failure.index}: ${failure.message}`, failure.index);
    job.aborted = true;
    finishJob(job);
  }
}

async function sendInitSegmentIfNeeded(job: Job, segments: MediaSegment[]): Promise<void> {
  if (job.initSegmentSent) return;
  const withMap = segments.find((s) => s.mapUri);
  if (!withMap?.mapUri) return;

  const buf = await fetchWithRetry(job, withMap.mapUri);
  job.muxWorker!.postMessage(
    { type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: -1, buffer: buf, isInitSegment: true },
    [buf],
  );
  job.initSegmentSent = true;
}

async function fetchAndDecryptSegment(
  job: Job,
  segment: MediaSegment,
  _index: number,
): Promise<ArrayBuffer> {
  void _index;
  const raw = await fetchWithRetry(job, segment.uri, segment.byteRange);
  job.bytesCaptured += raw.byteLength;

  if (!segment.key || segment.key.method === "NONE") {
    return raw;
  }
  reportProgress(job, "decrypting", {});
  return decryptSegment(raw, segment.key, segment.sequenceNumber, job.keyCache);
}

async function fetchWithRetry(
  job: Job,
  url: string,
  byteRange?: MediaSegment["byteRange"],
): Promise<ArrayBuffer> {
  const headers: Record<string, string> = {};
  if (byteRange) {
    const start = byteRange.offset ?? 0;
    const end = start + byteRange.length - 1;
    headers["Range"] = `bytes=${start}-${end}`;
  }
  const res = await fetchResponseWithRetry(job, url, { headers });
  return res.arrayBuffer();
}

/**
 * Shared fetch-with-retry engine used for both segment fetches and playlist
 * fetches (see fetchText). HTTP 429 gets separate, more generous handling
 * than a genuine error: it respects Retry-After when present, and updates
 * job.rateLimitedUntil — a cooldown shared across every fetch for this job,
 * so hitting 429 on one request throttles the job's whole aggregate request
 * rate instead of each concurrent fetch retrying independently on its own
 * schedule (which wouldn't reduce pressure on a rate-limiting server at all).
 */
async function fetchResponseWithRetry(job: Job, url: string, init?: RequestInit): Promise<Response> {
  const { segmentMaxRetries, segmentRetryBaseDelayMs, rateLimitDefaultBackoffMs, rateLimitMaxBackoffMs, rateLimitMaxRetries } =
    job.settings;

  let genericAttempt = 0;
  let rateLimitAttempt = 0;

  for (;;) {
    if (job.rateLimitedUntil > Date.now()) {
      await sleep(job.rateLimitedUntil - Date.now());
    }

    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      genericAttempt++;
      if (genericAttempt > segmentMaxRetries) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      await sleep(segmentRetryBaseDelayMs * 2 ** (genericAttempt - 1));
      continue;
    }

    if (res.status === 429) {
      rateLimitAttempt++;
      if (rateLimitAttempt > rateLimitMaxRetries) {
        throw new Error("HTTP 429 (rate limited) — giving up after repeated attempts");
      }
      const retryAfterMs = parseRetryAfterHeader(res.headers.get("Retry-After"));
      const delay = Math.min(
        retryAfterMs ?? rateLimitDefaultBackoffMs * 2 ** (rateLimitAttempt - 1),
        rateLimitMaxBackoffMs,
      );
      // max(), not assign: multiple concurrent fetches can each observe a
      // 429 independently — don't let one's smaller computed delay
      // shorten a cooldown another fetch already established.
      job.rateLimitedUntil = Math.max(job.rateLimitedUntil, Date.now() + delay);
      continue;
    }

    if (!res.ok && res.status !== 206) {
      genericAttempt++;
      if (genericAttempt > segmentMaxRetries) {
        throw new Error(`HTTP ${res.status}`);
      }
      await sleep(segmentRetryBaseDelayMs * 2 ** (genericAttempt - 1));
      continue;
    }

    return res;
  }
}

/** Parses a Retry-After header (delta-seconds or HTTP-date form) into a millisecond delay, or null if absent/unparseable. */
function parseRetryAfterHeader(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) {
    return Number(value) * 1000;
  }
  const parsedDate = Date.parse(value);
  return Number.isNaN(parsedDate) ? null : Math.max(0, parsedDate - Date.now());
}

// ---------------------------------------------------------------------------
// Live capture loop (spec §9)
// ---------------------------------------------------------------------------

async function liveCaptureLoop(job: Job, initialMedia: MediaPlaylist): Promise<void> {
  await sendInitSegmentIfNeeded(job, initialMedia.segments);
  await queueNewLiveSegments(job, initialMedia.segments);

  const pollIntervalMs = Math.max(1000, (initialMedia.targetDuration || 6) * 1000);

  while (!job.stopRequested && !job.aborted) {
    await sleep(pollIntervalMs);
    if (job.stopRequested || job.aborted) break;

    let text: string;
    try {
      text = await fetchText(job, job.mediaPlaylistUrl);
    } catch (err) {
      // Transient poll failures shouldn't kill an in-progress live capture;
      // log via progress message and keep polling.
      reportProgress(job, "live-capturing", {
        bytesCaptured: job.bytesCaptured,
        message: `Poll failed, retrying: ${(err as Error).message}`,
      });
      continue;
    }

    let parsed;
    try {
      parsed = parsePlaylist(text, job.mediaPlaylistUrl);
    } catch (err) {
      if (err instanceof HlsParseError) continue; // tolerate a transient bad poll
      throw err;
    }
    if (parsed.type !== "media") continue;

    await queueNewLiveSegments(job, parsed.segments);

    if (!parsed.isLive) {
      // Source ended on its own (#EXT-X-ENDLIST appeared) — finalize.
      break;
    }
  }

  finalizeMux(job);
}

async function queueNewLiveSegments(job: Job, segments: MediaSegment[]): Promise<void> {
  const newOnes = segments.filter((s) => s.sequenceNumber > job.lastKnownSequence);
  for (const seg of newOnes) {
    try {
      const buf = await fetchAndDecryptSegment(job, seg, 0);
      job.muxWorker!.postMessage({ type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: seg.sequenceNumber, buffer: buf }, [buf]);
      job.lastKnownSequence = Math.max(job.lastKnownSequence, seg.sequenceNumber);
      job.segmentsDone++;
      throttledProgress(job, "live-capturing", { bytesCaptured: job.bytesCaptured });
    } catch (err) {
      // A single dropped live segment shouldn't abort the whole capture;
      // report and continue (matches "keep this tab open" best-effort UX).
      reportProgress(job, "live-capturing", {
        bytesCaptured: job.bytesCaptured,
        message: `Dropped segment #${seg.sequenceNumber}: ${(err as Error).message}`,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Mux Worker wiring
// ---------------------------------------------------------------------------

function createMuxWorker(job: Job): Worker {
  const worker = new Worker(new URL("../workers/mux-worker.js", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (event) => handleMuxMessage(job, event.data);
  worker.onerror = (event) => {
    reportError(job, `Mux Worker crashed: ${event.message}`);
    finishJob(job);
  };
  return worker;
}

function finalizeMux(job: Job): void {
  reportProgress(job, "muxing", {});
  job.muxWorker?.postMessage({ type: "MUX_FINALIZE", jobId: job.id });
}

function handleMuxMessage(
  job: Job,
  msg: {
    type: string;
    jobId: string;
    percent?: number;
    resultBlob?: Blob;
    sizeBytes?: number;
    outputFileName?: string;
    message?: string;
  },
): void {
  switch (msg.type) {
    case "MUX_PROGRESS":
      reportProgress(job, "muxing", { percent: msg.percent });
      break;
    case "MUX_RESULT":
      void saveResult(job, msg.resultBlob!, msg.sizeBytes ?? msg.resultBlob!.size, msg.outputFileName!);
      break;
    case "MUX_ERROR":
      reportError(job, `Muxing failed: ${msg.message}`);
      finishJob(job);
      break;
  }
}

// ---------------------------------------------------------------------------
// Save: hand off to the background service worker (offscreen documents
// can't call chrome.downloads or chrome.storage themselves — see file header)
// ---------------------------------------------------------------------------

async function saveResult(job: Job, blob: Blob, sizeBytes: number, outputFileName: string): Promise<void> {
  reportProgress(job, "saving", {});

  const filename =
    job.renamedTo ??
    renderFilename(job.suggestedName || job.settings.filenameTemplate, {
      tabTitle: job.tabTitle,
      timestamp: Date.now(),
      sourceUrl: job.originUrl,
    });

  const objectUrl = URL.createObjectURL(blob);

  try {
    const response = (await chrome.runtime.sendMessage({
      type: "SAVE_FILE_REQUEST",
      jobId: job.id,
      blobUrl: objectUrl,
      filename,
      sizeBytes,
      sourceUrl: job.originUrl,
      durationMs: Date.now() - job.startedAt,
    })) as SaveFileResponse | undefined;

    if (!response?.ok) {
      throw new Error(response?.message ?? "Failed to save file (no response from background)");
    }

    // background.ts already appended history and notified the popup with
    // DOWNLOAD_COMPLETE once chrome.downloads.download() succeeded.
    reportProgress(job, "done", { percent: 100 });
  } catch (err) {
    reportError(job, `Failed to save file: ${(err as Error).message}`);
  } finally {
    // Object URLs held by chrome.downloads persist until revoked; give the
    // download a moment to register before revoking. Must be revoked from
    // this document since it's the one that created it.
    //
    // The Mux Worker deliberately left its OPFS output file in place (see
    // mux-worker.ts's handleFinalize) precisely so it would still exist
    // when chrome.downloads actually reads it — by this point that read has
    // already happened (the SAVE_FILE_REQUEST response above only resolves
    // once background.ts's chrome.downloads.onChanged listener confirms the
    // download really finished or failed). Piggyback the OPFS cleanup on
    // this same delayed callback rather than deleting immediately, in case
    // Chrome still touches the blob briefly after reporting completion.
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
      navigator.storage
        .getDirectory()
        .then((dir) => dir.removeEntry(outputFileName))
        .catch(() => {
          // best-effort; a leftover OPFS file just wastes quota until reclaimed
        });
    }, 60_000);
    finishJob(job);
  }
}

// ---------------------------------------------------------------------------
// Variant prompt (settings.variantStrategy === "prompt-user")
// ---------------------------------------------------------------------------

function promptVariant(job: Job, choices: VariantChoice[]): Promise<number> {
  return new Promise((resolve) => {
    job.variantChoiceResolver = resolve;
    chrome.runtime
      .sendMessage({ type: "PROMPT_VARIANT", jobId: job.id, choices })
      .catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// Progress / error reporting
// ---------------------------------------------------------------------------

function reportProgress(
  job: Job,
  phase: DownloadPhase,
  extra: { percent?: number; segmentsDone?: number; segmentsTotal?: number; bytesCaptured?: number; message?: string },
): void {
  chrome.runtime
    .sendMessage({
      type: "DOWNLOAD_PROGRESS",
      jobId: job.id,
      phase,
      ...extra,
    })
    .catch(() => {});
}

function throttledProgress(
  job: Job,
  phase: DownloadPhase,
  extra: { percent?: number; segmentsDone?: number; segmentsTotal?: number; bytesCaptured?: number },
): void {
  const now = Date.now();
  if (now - job.lastProgressPostAt < PROGRESS_THROTTLE_MS) return;
  job.lastProgressPostAt = now;
  reportProgress(job, phase, extra);
}

function reportError(job: Job, message: string, segmentIndex?: number): void {
  chrome.runtime
    .sendMessage({ type: "DOWNLOAD_ERROR", jobId: job.id, message, segmentIndex })
    .catch(() => {});
  reportProgress(job, "error", { message });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fetchText(job: Job, url: string): Promise<string> {
  let res: Response;
  try {
    res = await fetchResponseWithRetry(job, url);
  } catch (err) {
    throw new Error(`Couldn't fetch playlist (${(err as Error).message})`);
  }
  return res.text();
}

async function getSettings(): Promise<Settings> {
  try {
    const response = (await chrome.runtime.sendMessage({
      type: "GET_SETTINGS_REQUEST",
    })) as Partial<Settings> | undefined;
    return mergeSettings(response);
  } catch {
    // Background service worker unreachable (shouldn't happen in practice
    // since it's what spawned this offscreen document) — fall back to
    // defaults rather than failing the whole job over a settings read.
    return mergeSettings(undefined);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
