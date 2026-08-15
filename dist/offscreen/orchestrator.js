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
var SUPPORTED_CODEC_PREFIXES = [
  "avc1",
  // H.264
  "mp4a",
  // AAC / MP3-in-MP4
  "mp3"
];

// src/lib/hls-parser.ts
var HlsParseError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "HlsParseError";
  }
};
function parsePlaylist(text, playlistUrl) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0 || lines[0] !== "#EXTM3U") {
    throw new HlsParseError("Not a valid HLS playlist: missing #EXTM3U header");
  }
  const isMaster = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"));
  return isMaster ? parseMasterPlaylist(lines, playlistUrl) : parseMediaPlaylist(lines, playlistUrl);
}
function parseMasterPlaylist(lines, playlistUrl) {
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.startsWith("#EXT-X-STREAM-INF")) continue;
    const attrs = parseAttributeList(line.substring(line.indexOf(":") + 1));
    const uriLine = lines[i + 1];
    if (!uriLine || uriLine.startsWith("#")) {
      continue;
    }
    const bandwidth = Number(attrs.get("BANDWIDTH") ?? "0");
    const resolutionRaw = attrs.get("RESOLUTION");
    let resolution;
    if (resolutionRaw) {
      const [w, h] = resolutionRaw.split("x").map(Number);
      if (w && h) resolution = { width: w, height: h };
    }
    variants.push({
      uri: resolveUrl(uriLine, playlistUrl),
      bandwidth,
      resolution,
      codecs: stripQuotes(attrs.get("CODECS"))
    });
    i++;
  }
  return { type: "master", variants };
}
function parseMediaPlaylist(lines, playlistUrl) {
  const segments = [];
  let targetDuration = 0;
  let mediaSequenceStart = 0;
  let isLive = true;
  let pendingDuration = null;
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let currentKey;
  let currentMapUri;
  let sequenceNumber = 0;
  let lastByteRangeEnd = 0;
  let firstSegment = true;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-TARGETDURATION")) {
      targetDuration = Number(line.split(":")[1]);
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE")) {
      mediaSequenceStart = Number(line.split(":")[1]);
      sequenceNumber = mediaSequenceStart;
    } else if (line.startsWith("#EXT-X-ENDLIST")) {
      isLive = false;
    } else if (line.startsWith("#EXT-X-DISCONTINUITY")) {
      pendingDiscontinuity = true;
    } else if (line.startsWith("#EXT-X-KEY")) {
      currentKey = parseKeyTag(line, playlistUrl);
    } else if (line.startsWith("#EXT-X-MAP")) {
      const attrs = parseAttributeList(line.substring(line.indexOf(":") + 1));
      const uri = stripQuotes(attrs.get("URI"));
      currentMapUri = uri ? resolveUrl(uri, playlistUrl) : void 0;
    } else if (line.startsWith("#EXTINF")) {
      const rest = line.substring(line.indexOf(":") + 1);
      pendingDuration = Number(rest.split(",")[0]);
    } else if (line.startsWith("#EXT-X-BYTERANGE")) {
      pendingByteRange = parseByteRange(line, lastByteRangeEnd);
    } else if (!line.startsWith("#")) {
      const uri = resolveUrl(line, playlistUrl);
      if (pendingByteRange) {
        lastByteRangeEnd = (pendingByteRange.offset ?? lastByteRangeEnd) + pendingByteRange.length;
      }
      segments.push({
        uri,
        duration: pendingDuration ?? 0,
        sequenceNumber,
        byteRange: pendingByteRange ?? void 0,
        key: currentKey,
        discontinuity: pendingDiscontinuity,
        mapUri: currentMapUri
      });
      sequenceNumber++;
      pendingDuration = null;
      pendingByteRange = null;
      pendingDiscontinuity = false;
      firstSegment = false;
    }
  }
  return {
    type: "media",
    targetDuration,
    segments,
    isLive,
    mediaSequenceStart
  };
}
function parseKeyTag(line, playlistUrl) {
  const attrs = parseAttributeList(line.substring(line.indexOf(":") + 1));
  const method = stripQuotes(attrs.get("METHOD")) ?? "NONE";
  const uriRaw = stripQuotes(attrs.get("URI"));
  const iv = stripQuotes(attrs.get("IV"));
  return {
    method,
    uri: uriRaw ? resolveUrl(uriRaw, playlistUrl) : void 0,
    iv
  };
}
function parseByteRange(line, lastEnd) {
  const rest = line.substring(line.indexOf(":") + 1);
  const [lengthStr, offsetStr] = rest.split("@");
  const length = Number(lengthStr);
  const offset = offsetStr !== void 0 ? Number(offsetStr) : lastEnd;
  return { length, offset };
}
function parseAttributeList(input) {
  const attrs = /* @__PURE__ */ new Map();
  let i = 0;
  const n = input.length;
  while (i < n) {
    while (i < n && (input[i] === "," || input[i] === " ")) i++;
    if (i >= n) break;
    const eqIndex = input.indexOf("=", i);
    if (eqIndex === -1) break;
    const key = input.substring(i, eqIndex).trim();
    i = eqIndex + 1;
    let value;
    if (input[i] === '"') {
      const end = input.indexOf('"', i + 1);
      if (end === -1) {
        value = input.substring(i + 1);
        i = n;
      } else {
        value = input.substring(i, end + 1);
        i = end + 1;
      }
    } else {
      const commaIndex = input.indexOf(",", i);
      if (commaIndex === -1) {
        value = input.substring(i);
        i = n;
      } else {
        value = input.substring(i, commaIndex);
        i = commaIndex;
      }
    }
    attrs.set(key, value.trim());
  }
  return attrs;
}
function stripQuotes(value) {
  if (value === void 0) return void 0;
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.substring(1, value.length - 1);
  }
  return value;
}
function resolveUrl(uri, baseUrl) {
  return new URL(uri, baseUrl).toString();
}
function isSupportedCodecString(codecs) {
  if (!codecs) return true;
  const tokens = codecs.split(",").map((t) => t.trim().toLowerCase());
  return tokens.every(
    (token) => SUPPORTED_CODEC_PREFIXES.some((prefix) => token.startsWith(prefix))
  );
}
function selectHighestBandwidthVariant(master) {
  const supported = master.variants.filter((v) => isSupportedCodecString(v.codecs));
  if (supported.length === 0) return void 0;
  return supported.reduce((best, v) => v.bandwidth > best.bandwidth ? v : best);
}

// src/lib/aes128.ts
var DecryptionError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "DecryptionError";
  }
};
var KeyCache = class {
  constructor() {
    this.cache = /* @__PURE__ */ new Map();
  }
  async getKeyBytes(uri) {
    let pending = this.cache.get(uri);
    if (!pending) {
      pending = fetchKeyBytes(uri);
      this.cache.set(uri, pending);
    }
    try {
      return await pending;
    } catch (err) {
      this.cache.delete(uri);
      throw err;
    }
  }
  clear() {
    this.cache.clear();
  }
};
async function fetchKeyBytes(uri) {
  let res;
  try {
    res = await fetch(uri);
  } catch (err) {
    throw new DecryptionError(
      `Couldn't fetch decryption key: network error (${err.message})`
    );
  }
  if (!res.ok) {
    throw new DecryptionError(`Couldn't fetch decryption key: HTTP ${res.status}`);
  }
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength !== 16) {
    throw new DecryptionError(
      `Decryption key has unexpected length ${bytes.byteLength} (expected 16 bytes)`
    );
  }
  return bytes;
}
function deriveIv(keyInfo, sequenceNumber) {
  if (keyInfo.iv) {
    const hex = keyInfo.iv.startsWith("0x") || keyInfo.iv.startsWith("0X") ? keyInfo.iv.slice(2) : keyInfo.iv;
    if (hex.length !== 32) {
      throw new DecryptionError(`Malformed #EXT-X-KEY IV attribute: "${keyInfo.iv}"`);
    }
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, sequenceNumber >>> 0, false);
  return iv;
}
async function decryptSegment(segmentBytes, keyInfo, sequenceNumber, keyCache) {
  if (keyInfo.method !== "AES-128") {
    throw new DecryptionError(`Unsupported encryption method: ${keyInfo.method}`);
  }
  if (!keyInfo.uri) {
    throw new DecryptionError("#EXT-X-KEY METHOD=AES-128 is missing a URI attribute");
  }
  const keyBytes = await keyCache.getKeyBytes(keyInfo.uri);
  const iv = deriveIv(keyInfo, sequenceNumber);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );
  try {
    return await crypto.subtle.decrypt(
      { name: "AES-CBC", iv },
      cryptoKey,
      segmentBytes
    );
  } catch (err) {
    throw new DecryptionError(
      `Failed to decrypt segment #${sequenceNumber}: ${err.message}`
    );
  }
}

// src/lib/filename.ts
var ILLEGAL_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
var RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
var MAX_FILENAME_LENGTH = 200;
function sanitizeFilenameComponent(input) {
  let cleaned = input.replace(ILLEGAL_CHARS, "_").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) cleaned = "download";
  if (RESERVED_WINDOWS_NAMES.test(cleaned)) cleaned = `_${cleaned}`;
  cleaned = cleaned.replace(/[. ]+$/g, "");
  if (cleaned.length === 0) cleaned = "download";
  return cleaned;
}
function isoTimestamp(epochMs) {
  return new Date(epochMs).toISOString().replace(/:/g, "-").replace(/\..+$/, "");
}
function renderFilename(template, vars) {
  let hostname = "stream";
  try {
    hostname = new URL(vars.sourceUrl).hostname;
  } catch {
  }
  let rendered = template.replaceAll("{tabTitle}", vars.tabTitle || "video").replaceAll("{timestamp}", isoTimestamp(vars.timestamp)).replaceAll("{hostname}", hostname);
  if (!rendered.trim()) {
    rendered = `video-${isoTimestamp(vars.timestamp)}.mp4`;
  }
  const hasMp4Ext = /\.mp4$/i.test(rendered);
  const base = hasMp4Ext ? rendered.slice(0, -4) : rendered;
  const sanitizedBase = sanitizeFilenameComponent(base).slice(
    0,
    MAX_FILENAME_LENGTH - 4
  );
  return `${sanitizedBase}.mp4`;
}
function sanitizeUserFilename(input) {
  let base = input.trim();
  if (/\.mp4$/i.test(base)) base = base.slice(0, -4);
  const sanitizedBase = sanitizeFilenameComponent(base).slice(0, MAX_FILENAME_LENGTH - 4);
  return `${sanitizedBase}.mp4`;
}

// src/offscreen/orchestrator.ts
var PROGRESS_THROTTLE_MS = 250;
var jobs = /* @__PURE__ */ new Map();
var jobParams = /* @__PURE__ */ new Map();
var renames = /* @__PURE__ */ new Map();
chrome.runtime.onMessage.addListener((message) => {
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
async function startJob(params) {
  const settings = await getSettings();
  const job = {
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
    mediaPlaylistUrl: params.url
  };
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
function finishJob(job) {
  if (job.liveTimer) clearTimeout(job.liveTimer);
  try {
    job.muxWorker?.postMessage({ type: "MUX_ABORT", jobId: job.id });
    job.muxWorker?.terminate();
  } catch {
  }
  jobs.delete(job.id);
  renames.delete(job.id);
  if (jobs.size === 0) {
    chrome.runtime.sendMessage({ type: "OFFSCREEN_IDLE" }).catch(() => {
    });
  }
}
async function runJob(job) {
  reportProgress(job, "fetching-playlist", { percent: void 0 });
  const topText = await fetchText(job, job.originUrl);
  const topParsed = parsePlaylist(topText, job.originUrl);
  let media;
  if (topParsed.type === "master") {
    reportProgress(job, "selecting-variant", {});
    const supported = topParsed.variants.filter((v) => isSupportedCodecString(v.codecs));
    if (supported.length === 0) {
      reportError(job, "No supported video/audio track found");
      finishJob(job);
      return;
    }
    let chosenUrl;
    if (job.settings.variantStrategy === "prompt-user") {
      const choices = supported.map((v, index) => ({
        index,
        bandwidth: v.bandwidth,
        resolution: v.resolution ? `${v.resolution.width}x${v.resolution.height}` : void 0,
        codecs: v.codecs
      }));
      const chosenIndex = await promptVariant(job, choices);
      chosenUrl = supported[chosenIndex]?.uri ?? supported[0].uri;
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
  } else if (media.segments.length === 0) {
    reportError(job, "Playlist contains no segments");
    finishJob(job);
    return;
  }
  const firstCodecCheck = media.segments[0];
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
  reportProgress(job, "live-capturing", { bytesCaptured: 0 });
  await liveCaptureLoop(job, media);
}
async function downloadVodSegments(job, segments) {
  reportProgress(job, "fetching-segments", { segmentsDone: 0, segmentsTotal: segments.length });
  await sendInitSegmentIfNeeded(job, segments);
  const concurrency = Math.max(1, job.settings.maxConcurrentFetches);
  let nextToDispatch = 0;
  let nextToSend = 0;
  const ready = /* @__PURE__ */ new Map();
  const failureRef = { value: null };
  let inFlight = 0;
  await new Promise((resolve) => {
    const maybeDispatch = () => {
      if (failureRef.value || job.aborted) {
        resolve();
        return;
      }
      while (inFlight < concurrency && nextToDispatch < segments.length && !failureRef.value) {
        const index = nextToDispatch++;
        inFlight++;
        fetchAndDecryptSegment(job, segments[index], index).then((buf) => {
          ready.set(index, buf);
          drain();
        }).catch((err) => {
          failureRef.value = { index, message: err.message };
        }).finally(() => {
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
        const buf = ready.get(nextToSend);
        ready.delete(nextToSend);
        job.muxWorker.postMessage({ type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: segments[nextToSend].sequenceNumber, buffer: buf }, [buf]);
        nextToSend++;
        job.segmentsDone = nextToSend;
        throttledProgress(job, "fetching-segments", {
          segmentsDone: nextToSend,
          segmentsTotal: segments.length,
          percent: Math.round(nextToSend / segments.length * 100)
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
async function sendInitSegmentIfNeeded(job, segments) {
  if (job.initSegmentSent) return;
  const withMap = segments.find((s) => s.mapUri);
  if (!withMap?.mapUri) return;
  const buf = await fetchWithRetry(job, withMap.mapUri);
  job.muxWorker.postMessage(
    { type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: -1, buffer: buf, isInitSegment: true },
    [buf]
  );
  job.initSegmentSent = true;
}
async function fetchAndDecryptSegment(job, segment, _index) {
  const raw = await fetchWithRetry(job, segment.uri, segment.byteRange);
  job.bytesCaptured += raw.byteLength;
  if (!segment.key || segment.key.method === "NONE") {
    return raw;
  }
  reportProgress(job, "decrypting", {});
  return decryptSegment(raw, segment.key, segment.sequenceNumber, job.keyCache);
}
async function fetchWithRetry(job, url, byteRange) {
  const headers = {};
  if (byteRange) {
    const start = byteRange.offset ?? 0;
    const end = start + byteRange.length - 1;
    headers["Range"] = `bytes=${start}-${end}`;
  }
  const res = await fetchResponseWithRetry(job, url, { headers });
  return res.arrayBuffer();
}
async function fetchResponseWithRetry(job, url, init) {
  const { segmentMaxRetries, segmentRetryBaseDelayMs, rateLimitDefaultBackoffMs, rateLimitMaxBackoffMs, rateLimitMaxRetries } = job.settings;
  let genericAttempt = 0;
  let rateLimitAttempt = 0;
  for (; ; ) {
    if (job.rateLimitedUntil > Date.now()) {
      await sleep(job.rateLimitedUntil - Date.now());
    }
    let res;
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
        throw new Error("HTTP 429 (rate limited) \u2014 giving up after repeated attempts");
      }
      const retryAfterMs = parseRetryAfterHeader(res.headers.get("Retry-After"));
      const delay = Math.min(
        retryAfterMs ?? rateLimitDefaultBackoffMs * 2 ** (rateLimitAttempt - 1),
        rateLimitMaxBackoffMs
      );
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
function parseRetryAfterHeader(value) {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) {
    return Number(value) * 1e3;
  }
  const parsedDate = Date.parse(value);
  return Number.isNaN(parsedDate) ? null : Math.max(0, parsedDate - Date.now());
}
async function liveCaptureLoop(job, initialMedia) {
  await sendInitSegmentIfNeeded(job, initialMedia.segments);
  await queueNewLiveSegments(job, initialMedia.segments);
  const pollIntervalMs = Math.max(1e3, (initialMedia.targetDuration || 6) * 1e3);
  while (!job.stopRequested && !job.aborted) {
    await sleep(pollIntervalMs);
    if (job.stopRequested || job.aborted) break;
    let text;
    try {
      text = await fetchText(job, job.mediaPlaylistUrl);
    } catch (err) {
      reportProgress(job, "live-capturing", {
        bytesCaptured: job.bytesCaptured,
        message: `Poll failed, retrying: ${err.message}`
      });
      continue;
    }
    let parsed;
    try {
      parsed = parsePlaylist(text, job.mediaPlaylistUrl);
    } catch (err) {
      if (err instanceof HlsParseError) continue;
      throw err;
    }
    if (parsed.type !== "media") continue;
    await queueNewLiveSegments(job, parsed.segments);
    if (!parsed.isLive) {
      break;
    }
  }
  finalizeMux(job);
}
async function queueNewLiveSegments(job, segments) {
  const newOnes = segments.filter((s) => s.sequenceNumber > job.lastKnownSequence);
  for (const seg of newOnes) {
    try {
      const buf = await fetchAndDecryptSegment(job, seg, 0);
      job.muxWorker.postMessage({ type: "MUX_SEGMENT", jobId: job.id, sequenceNumber: seg.sequenceNumber, buffer: buf }, [buf]);
      job.lastKnownSequence = Math.max(job.lastKnownSequence, seg.sequenceNumber);
      job.segmentsDone++;
      throttledProgress(job, "live-capturing", { bytesCaptured: job.bytesCaptured });
    } catch (err) {
      reportProgress(job, "live-capturing", {
        bytesCaptured: job.bytesCaptured,
        message: `Dropped segment #${seg.sequenceNumber}: ${err.message}`
      });
    }
  }
}
function createMuxWorker(job) {
  const worker = new Worker(new URL("../workers/mux-worker.js", import.meta.url), {
    type: "module"
  });
  worker.onmessage = (event) => handleMuxMessage(job, event.data);
  worker.onerror = (event) => {
    reportError(job, `Mux Worker crashed: ${event.message}`);
    finishJob(job);
  };
  return worker;
}
function finalizeMux(job) {
  reportProgress(job, "muxing", {});
  job.muxWorker?.postMessage({ type: "MUX_FINALIZE", jobId: job.id });
}
function handleMuxMessage(job, msg) {
  switch (msg.type) {
    case "MUX_PROGRESS":
      reportProgress(job, "muxing", { percent: msg.percent });
      break;
    case "MUX_RESULT":
      void saveResult(job, msg.resultBlob, msg.sizeBytes ?? msg.resultBlob.size, msg.outputFileName);
      break;
    case "MUX_ERROR":
      reportError(job, `Muxing failed: ${msg.message}`);
      finishJob(job);
      break;
  }
}
async function saveResult(job, blob, sizeBytes, outputFileName) {
  reportProgress(job, "saving", {});
  const filename = job.renamedTo ?? renderFilename(job.suggestedName || job.settings.filenameTemplate, {
    tabTitle: job.tabTitle,
    timestamp: Date.now(),
    sourceUrl: job.originUrl
  });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SAVE_FILE_REQUEST",
      jobId: job.id,
      blobUrl: objectUrl,
      filename,
      sizeBytes,
      sourceUrl: job.originUrl,
      durationMs: Date.now() - job.startedAt
    });
    if (!response?.ok) {
      throw new Error(response?.message ?? "Failed to save file (no response from background)");
    }
    reportProgress(job, "done", { percent: 100 });
  } catch (err) {
    reportError(job, `Failed to save file: ${err.message}`);
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
      navigator.storage.getDirectory().then((dir) => dir.removeEntry(outputFileName)).catch(() => {
      });
    }, 6e4);
    finishJob(job);
  }
}
function promptVariant(job, choices) {
  return new Promise((resolve) => {
    job.variantChoiceResolver = resolve;
    chrome.runtime.sendMessage({ type: "PROMPT_VARIANT", jobId: job.id, choices }).catch(() => {
    });
  });
}
function reportProgress(job, phase, extra) {
  chrome.runtime.sendMessage({
    type: "DOWNLOAD_PROGRESS",
    jobId: job.id,
    phase,
    ...extra
  }).catch(() => {
  });
}
function throttledProgress(job, phase, extra) {
  const now = Date.now();
  if (now - job.lastProgressPostAt < PROGRESS_THROTTLE_MS) return;
  job.lastProgressPostAt = now;
  reportProgress(job, phase, extra);
}
function reportError(job, message, segmentIndex) {
  chrome.runtime.sendMessage({ type: "DOWNLOAD_ERROR", jobId: job.id, message, segmentIndex }).catch(() => {
  });
  reportProgress(job, "error", { message });
}
async function fetchText(job, url) {
  let res;
  try {
    res = await fetchResponseWithRetry(job, url);
  } catch (err) {
    throw new Error(`Couldn't fetch playlist (${err.message})`);
  }
  return res.text();
}
async function getSettings() {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "GET_SETTINGS_REQUEST"
    });
    return mergeSettings(response);
  } catch {
    return mergeSettings(void 0);
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
//# sourceMappingURL=orchestrator.js.map
