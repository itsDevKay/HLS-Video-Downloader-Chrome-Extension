// src/lib/avc.ts
function splitAnnexBToNalUnits(buf) {
  const starts = [];
  let i = 0;
  while (i < buf.length - 2) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push(i + 3);
      i += 3;
    } else {
      i++;
    }
  }
  const nals = [];
  for (let n = 0; n < starts.length; n++) {
    let start = starts[n];
    let end = n + 1 < starts.length ? starts[n + 1] - 3 : buf.length;
    while (end > start && buf[end - 1] === 0) end--;
    if (end <= start) continue;
    const type = buf[start] & 31;
    nals.push({ type, data: buf.slice(start, end) });
  }
  return nals;
}
function packageAccessUnit(nals) {
  const sps = [];
  const pps = [];
  const sampleNals = [];
  let keyframe = false;
  for (const nal of nals) {
    if (nal.type === 7) sps.push(nal.data);
    else if (nal.type === 8) pps.push(nal.data);
    else if (nal.type === 9) continue;
    else {
      if (nal.type === 5) keyframe = true;
      sampleNals.push(nal);
    }
  }
  const total = sampleNals.reduce((sum, n) => sum + 4 + n.data.length, 0);
  const data = new Uint8Array(total);
  let offset = 0;
  for (const nal of sampleNals) {
    const view = new DataView(data.buffer, data.byteOffset + offset, 4);
    view.setUint32(0, nal.data.length, false);
    offset += 4;
    data.set(nal.data, offset);
    offset += nal.data.length;
  }
  return { data, keyframe, sps, pps };
}
function buildAvcDecoderConfigurationRecord(spsList, ppsList) {
  if (spsList.length === 0) {
    throw new Error("Cannot build avcC: no SPS available");
  }
  const sps = spsList[0];
  const parts = [
    1,
    // configurationVersion
    sps[1],
    // AVCProfileIndication
    sps[2],
    // profile_compatibility
    sps[3],
    // AVCLevelIndication
    255,
    // reserved(6)=111111 + lengthSizeMinusOne(2)=11 -> 4-byte NAL lengths
    224 | spsList.length & 31
    // reserved(3)=111 + numOfSPS(5)
  ];
  const bytes = [...parts];
  for (const s of spsList) {
    bytes.push(s.length >> 8 & 255, s.length & 255);
    for (const b of s) bytes.push(b);
  }
  bytes.push(ppsList.length & 255);
  for (const p of ppsList) {
    bytes.push(p.length >> 8 & 255, p.length & 255);
    for (const b of p) bytes.push(b);
  }
  return new Uint8Array(bytes);
}
var BitReader = class {
  // bit position
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  byteAt(i) {
    return this.bytes[i] ?? 0;
  }
  readBit() {
    const byte = this.byteAt(this.pos >> 3);
    const bit = byte >> 7 - (this.pos & 7) & 1;
    this.pos++;
    return bit;
  }
  readBits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v << 1 | this.readBit();
    return v >>> 0;
  }
  /** Exp-Golomb unsigned. */
  readUE() {
    let leadingZeros = 0;
    while (this.readBit() === 0 && leadingZeros < 32) leadingZeros++;
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }
  /** Exp-Golomb signed. */
  readSE() {
    const v = this.readUE();
    return v % 2 === 0 ? -(v >> 1) : v + 1 >> 1;
  }
};
function stripEmulationPrevention(nal) {
  const out = [];
  let zeroRun = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeroRun >= 2 && b === 3 && i + 1 < nal.length && nal[i + 1] <= 3) {
      zeroRun = 0;
      continue;
    }
    out.push(b);
    zeroRun = b === 0 ? zeroRun + 1 : 0;
  }
  return new Uint8Array(out);
}
function parseSpsDimensions(spsNal) {
  try {
    const rbsp = stripEmulationPrevention(spsNal.slice(1));
    const r = new BitReader(rbsp);
    const profileIdc = r.readBits(8);
    r.readBits(8);
    const levelIdc = r.readBits(8);
    r.readUE();
    const HIGH_PROFILES = /* @__PURE__ */ new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (HIGH_PROFILES.has(profileIdc)) {
      const chromaFormatIdc = r.readUE();
      if (chromaFormatIdc === 3) r.readBit();
      r.readUE();
      r.readUE();
      r.readBit();
      const seqScalingMatrixPresent = r.readBit();
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const present = r.readBit();
          if (present) skipScalingList(r, i < 6 ? 16 : 64);
        }
      }
    }
    r.readUE();
    const picOrderCntType = r.readUE();
    if (picOrderCntType === 0) {
      r.readUE();
    } else if (picOrderCntType === 1) {
      r.readBit();
      r.readSE();
      r.readSE();
      const numRefFrames = r.readUE();
      for (let i = 0; i < numRefFrames; i++) r.readSE();
    }
    r.readUE();
    r.readBit();
    const picWidthInMbsMinus1 = r.readUE();
    const picHeightInMapUnitsMinus1 = r.readUE();
    const frameMbsOnlyFlag = r.readBit();
    if (!frameMbsOnlyFlag) r.readBit();
    r.readBit();
    let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
    const frameCroppingFlag = r.readBit();
    if (frameCroppingFlag) {
      cropLeft = r.readUE();
      cropRight = r.readUE();
      cropTop = r.readUE();
      cropBottom = r.readUE();
    }
    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * 2;
    const heightMul = frameMbsOnlyFlag ? 1 : 2;
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * 2 * heightMul;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    return { width, height, profileIdc, levelIdc };
  } catch {
    return null;
  }
}
function skipScalingList(r, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const deltaScale = r.readSE();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

// src/lib/aac.ts
var SAMPLE_RATES = [
  96e3,
  88200,
  64e3,
  48e3,
  44100,
  32e3,
  24e3,
  22050,
  16e3,
  12e3,
  11025,
  8e3,
  7350
];
function isAdtsSyncWord(buf, offset) {
  return offset + 7 <= buf.length && buf[offset] === 255 && (buf[offset + 1] & 246) === 240;
}
function parseAdtsHeaderConfig(buf, offset) {
  const profile = buf[offset + 2] >> 6 & 3;
  const samplingFrequencyIndex = buf[offset + 2] >> 2 & 15;
  const channelConfiguration = (buf[offset + 2] & 1) << 2 | buf[offset + 3] >> 6 & 3;
  return {
    audioObjectType: profile + 1,
    samplingFrequencyIndex,
    sampleRate: SAMPLE_RATES[samplingFrequencyIndex] ?? 48e3,
    channelConfiguration
  };
}
function splitAdtsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 7 <= buf.length) {
    if (!isAdtsSyncWord(buf, offset)) break;
    const protectionAbsent = buf[offset + 1] & 1;
    const headerLength = protectionAbsent ? 7 : 9;
    const frameLength = (buf[offset + 3] & 3) << 11 | buf[offset + 4] << 3 | buf[offset + 5] >> 5 & 7;
    if (frameLength < headerLength || offset + frameLength > buf.length) break;
    frames.push({
      data: buf.slice(offset + headerLength, offset + frameLength),
      frameLength
    });
    offset += frameLength;
  }
  return frames;
}
function buildAudioSpecificConfig(config) {
  const b0 = (config.audioObjectType & 31) << 3 | (config.samplingFrequencyIndex & 15) >> 1;
  const b1 = (config.samplingFrequencyIndex & 1) << 7 | (config.channelConfiguration & 15) << 3;
  return new Uint8Array([b0, b1]);
}

// src/lib/ts-demuxer.ts
var TS_PACKET_SIZE = 188;
var SYNC_BYTE = 71;
var STREAM_TYPE_H264 = 27;
var STREAM_TYPE_AAC_ADTS = 15;
var TsDemuxError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "TsDemuxError";
  }
};
var IncrementalTsDemuxer = class {
  constructor() {
    this.onVideoSample = null;
    this.onAudioSample = null;
    this.pmtPid = null;
    this.videoPid = null;
    this.audioPid = null;
    this.pesBuffers = /* @__PURE__ */ new Map();
    this.sawFirstSync = false;
    this.desynced = false;
    this.carry = new Uint8Array(0);
    this.spsList = [];
    this.ppsList = [];
    this.dimensions = null;
    this.videoSampleCount = 0;
    this.audioConfig = null;
    this.audioSampleCount = 0;
  }
  pushChunk(chunk) {
    if (this.desynced) return;
    let data;
    if (this.carry.length > 0) {
      data = new Uint8Array(this.carry.length + chunk.length);
      data.set(this.carry, 0);
      data.set(chunk, this.carry.length);
    } else {
      data = chunk;
    }
    this.carry = new Uint8Array(0);
    let offset;
    if (!this.sawFirstSync) {
      const startOffset = findFirstSyncByte(data);
      if (startOffset < 0) {
        this.carry = data;
        return;
      }
      this.sawFirstSync = true;
      offset = startOffset;
    } else {
      offset = 0;
    }
    for (; offset + TS_PACKET_SIZE <= data.length; offset += TS_PACKET_SIZE) {
      if (data[offset] !== SYNC_BYTE) {
        const resync = findFirstSyncByte(data, offset + 1);
        if (resync < 0) {
          this.desynced = true;
          return;
        }
        offset = resync - TS_PACKET_SIZE;
        continue;
      }
      const b1 = data[offset + 1];
      const b2 = data[offset + 2];
      const b3 = data[offset + 3];
      const transportErrorIndicator = (b1 & 128) !== 0;
      if (transportErrorIndicator) continue;
      const payloadUnitStart = (b1 & 64) !== 0;
      const pid = (b1 & 31) << 8 | b2;
      const adaptationFieldControl = b3 >> 4 & 3;
      let payloadStart = offset + 4;
      if (adaptationFieldControl === 0) continue;
      if (adaptationFieldControl === 2) continue;
      if (adaptationFieldControl === 3) {
        const adaptationLength = data[payloadStart] ?? 0;
        payloadStart += 1 + adaptationLength;
      }
      const payloadEnd = offset + TS_PACKET_SIZE;
      if (payloadStart >= payloadEnd) continue;
      if (pid === 0) {
        if (!payloadUnitStart) continue;
        const pointerField = data[payloadStart];
        const sectionStart = payloadStart + 1 + pointerField;
        this.pmtPid = parsePat(data, sectionStart, payloadEnd);
        continue;
      }
      if (this.pmtPid !== null && pid === this.pmtPid) {
        if (!payloadUnitStart) continue;
        const pointerField = data[payloadStart];
        const sectionStart = payloadStart + 1 + pointerField;
        const streams = parsePmt(data, sectionStart, payloadEnd);
        if (this.videoPid === null) this.videoPid = streams.videoPid;
        if (this.audioPid === null) this.audioPid = streams.audioPid;
        continue;
      }
      if (pid !== this.videoPid && pid !== this.audioPid) continue;
      if (payloadUnitStart) {
        this.flushPes(pid);
        if (!this.pesBuffers.has(pid)) this.pesBuffers.set(pid, { pid, chunks: [], totalLength: 0 });
      }
      const acc = this.pesBuffers.get(pid);
      if (!acc) continue;
      const payload = data.slice(payloadStart, payloadEnd);
      acc.chunks.push(payload);
      acc.totalLength += payload.length;
    }
    if (offset < data.length) this.carry = data.slice(offset);
  }
  /** Flush any still-open PES units and return the derived track metadata. */
  finish() {
    if (!this.sawFirstSync) {
      throw new TsDemuxError("No MPEG-TS sync byte found \u2014 not a valid .ts stream");
    }
    if (this.videoPid !== null) this.flushPes(this.videoPid);
    if (this.audioPid !== null) this.flushPes(this.audioPid);
    const video = this.videoSampleCount > 0 && this.spsList.length > 0 && this.ppsList.length > 0 ? {
      avcDecoderConfig: buildAvcDecoderConfigurationRecord(this.spsList, this.ppsList),
      width: this.dimensions?.width ?? 0,
      height: this.dimensions?.height ?? 0
    } : null;
    const audio = this.audioSampleCount > 0 && this.audioConfig ? {
      audioSpecificConfig: buildAudioSpecificConfig(this.audioConfig),
      sampleRate: this.audioConfig.sampleRate,
      channels: this.audioConfig.channelConfiguration || 2
    } : null;
    return { video, audio };
  }
  flushPes(pid) {
    const acc = this.pesBuffers.get(pid);
    if (!acc || acc.totalLength === 0) return;
    const combined = concatChunks(acc.chunks, acc.totalLength);
    acc.chunks = [];
    acc.totalLength = 0;
    if (pid === this.videoPid) this.handleVideoPes(combined);
    else if (pid === this.audioPid) this.handleAudioPes(combined);
  }
  handleVideoPes(pesBuf) {
    const pes = parsePes(pesBuf);
    if (!pes) return;
    const nals = splitAnnexBToNalUnits(pes.payload);
    if (nals.length === 0) return;
    const packaged = packageAccessUnit(nals);
    if (packaged.sps.length > 0) {
      this.spsList = packaged.sps;
      const dims = parseSpsDimensions(packaged.sps[0]);
      if (dims) this.dimensions = dims;
    }
    if (packaged.pps.length > 0) this.ppsList = packaged.pps;
    if (packaged.data.length === 0) return;
    this.videoSampleCount++;
    this.onVideoSample?.({
      data: packaged.data,
      pts: pes.pts,
      dts: pes.dts || pes.pts,
      keyframe: packaged.keyframe
    });
  }
  handleAudioPes(pesBuf) {
    const pes = parsePes(pesBuf);
    if (!pes) return;
    const frames = splitAdtsFrames(pes.payload);
    if (frames.length === 0) return;
    if (!this.audioConfig) {
      this.audioConfig = parseAdtsHeaderConfig(pes.payload, 0);
    }
    const sampleRate = this.audioConfig.sampleRate;
    const ticksPerFrame = 1024 / sampleRate * 9e4;
    for (let i = 0; i < frames.length; i++) {
      this.audioSampleCount++;
      this.onAudioSample?.({
        data: frames[i].data,
        pts: pes.pts + i * ticksPerFrame
      });
    }
  }
};
function parsePat(buf, sectionStart, sectionEnd) {
  const tableId = buf[sectionStart];
  if (tableId !== 0) return null;
  const sectionLength = (buf[sectionStart + 1] & 15) << 8 | buf[sectionStart + 2];
  const sectionEndActual = Math.min(sectionEnd, sectionStart + 3 + sectionLength);
  let offset = sectionStart + 8;
  while (offset + 4 <= sectionEndActual - 4) {
    const programNumber = buf[offset] << 8 | buf[offset + 1];
    const pid = (buf[offset + 2] & 31) << 8 | buf[offset + 3];
    if (programNumber !== 0) return pid;
    offset += 4;
  }
  return null;
}
function parsePmt(buf, sectionStart, sectionEnd) {
  let videoPid = null;
  let audioPid = null;
  const tableId = buf[sectionStart];
  if (tableId !== 2) return { videoPid, audioPid };
  const sectionLength = (buf[sectionStart + 1] & 15) << 8 | buf[sectionStart + 2];
  const sectionEndActual = Math.min(sectionEnd, sectionStart + 3 + sectionLength);
  const programInfoLength = (buf[sectionStart + 10] & 15) << 8 | buf[sectionStart + 11];
  let offset = sectionStart + 12 + programInfoLength;
  while (offset + 5 <= sectionEndActual - 4) {
    const streamType = buf[offset];
    const elementaryPid = (buf[offset + 1] & 31) << 8 | buf[offset + 2];
    const esInfoLength = (buf[offset + 3] & 15) << 8 | buf[offset + 4];
    if (streamType === STREAM_TYPE_H264 && videoPid === null) videoPid = elementaryPid;
    else if (streamType === STREAM_TYPE_AAC_ADTS && audioPid === null) audioPid = elementaryPid;
    offset += 5 + esInfoLength;
  }
  return { videoPid, audioPid };
}
function parsePes(buf) {
  if (buf.length < 9) return null;
  if (buf[0] !== 0 || buf[1] !== 0 || buf[2] !== 1) return null;
  const ptsDtsFlags = buf[7] >> 6 & 3;
  const headerDataLength = buf[8];
  const payloadStart = 9 + headerDataLength;
  if (payloadStart > buf.length) return null;
  let pts = 0;
  let dts = 0;
  if (ptsDtsFlags & 2) {
    pts = readTimestamp(buf, 9);
    dts = ptsDtsFlags & 1 ? readTimestamp(buf, 14) : pts;
  }
  return { pts, dts, payload: buf.slice(payloadStart) };
}
function readTimestamp(buf, offset) {
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  const b4 = buf[offset + 4];
  const high = b0 >> 1 & 7;
  const mid = (b1 << 7 | b2 >> 1) & 32767;
  const low = (b3 << 7 | b4 >> 1) & 32767;
  return high * 2 ** 30 + mid * 2 ** 15 + low;
}
function findFirstSyncByte(buf, from = 0) {
  for (let i = from; i + TS_PACKET_SIZE * 2 < buf.length; i++) {
    if (buf[i] === SYNC_BYTE && buf[i + TS_PACKET_SIZE] === SYNC_BYTE && buf[i + TS_PACKET_SIZE * 2] === SYNC_BYTE) {
      return i;
    }
  }
  return -1;
}
function concatChunks(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// src/workers/mux-worker.ts
import LibAVModule from "../../vendor/libav/libav.mjs";
var LibAVFactory = LibAVModule.LibAV;
var OUTPUT_TIME_BASE_DEN = 9e4;
var AAC_LC_SAMPLES_PER_FRAME = 1024;
var MAX_SOURCE_BYTES = 16 * 1024 ** 3;
var FMP4_TEMP_NAME = "seg.mp4";
var jobs = /* @__PURE__ */ new Map();
self.onmessage = async (event) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "MUX_INIT":
        await handleInit(msg);
        break;
      case "MUX_SEGMENT":
        await handleSegment(msg);
        break;
      case "MUX_FINALIZE":
        await handleFinalize(msg);
        break;
      case "MUX_ABORT":
        handleAbort(msg);
        break;
    }
  } catch (err) {
    postError(msg.jobId, err);
  }
};
async function handleInit(msg) {
  const job = {
    isFmp4: msg.isFmp4,
    initSegment: null,
    libav: null,
    aborted: false,
    tsDemuxer: null,
    videoSamples: [],
    audioSamples: [],
    packets: [],
    muxer: null,
    codecparPtrs: [],
    codecCtxPtrs: [],
    outputFileName: `mux-${msg.jobId}.mp4`,
    outputFileHandle: null,
    bytesIngested: 0
  };
  if (!msg.isFmp4) {
    const demuxer = new IncrementalTsDemuxer();
    demuxer.onVideoSample = (s) => job.videoSamples.push(s);
    demuxer.onAudioSample = (s) => job.audioSamples.push(s);
    job.tsDemuxer = demuxer;
  }
  jobs.set(msg.jobId, job);
  job.libav = await LibAVFactory({ noworker: true });
}
async function handleSegment(msg) {
  const job = jobs.get(msg.jobId);
  if (!job || job.aborted) return;
  const bytes = new Uint8Array(msg.buffer);
  if (msg.isInitSegment) {
    job.initSegment = bytes;
    return;
  }
  job.bytesIngested += bytes.byteLength;
  if (job.bytesIngested > MAX_SOURCE_BYTES) {
    throw new Error(
      `This stream is too large to download (exceeds the ${(MAX_SOURCE_BYTES / 1024 ** 3).toFixed(0)} GB limit)`
    );
  }
  if (job.isFmp4) {
    await handleFmp4Segment(job, bytes);
  } else {
    job.tsDemuxer.pushChunk(bytes);
  }
}
async function handleFinalize(msg) {
  const job = jobs.get(msg.jobId);
  if (!job || !job.libav) {
    postError(msg.jobId, new Error("No active mux job to finalize"));
    return;
  }
  if (job.aborted) return;
  try {
    if (job.isFmp4) {
      if (!job.muxer) {
        throw new Error("No supported video/audio track found (expected H.264 video and/or AAC audio)");
      }
    } else {
      const meta = job.tsDemuxer.finish();
      if (!meta.video && !meta.audio) {
        throw new Error("No supported video/audio track found (expected H.264 video and/or AAC audio)");
      }
      await openTsMuxer(job, meta);
    }
    const libav = job.libav;
    const { oc, pb, pkt } = job.muxer;
    job.packets.sort((a, b) => a.dts - b.dts);
    if (job.packets.length === 0) {
      throw new Error(
        job.isFmp4 ? "fMP4 input produced no packets to remux" : "No samples extracted from MPEG-TS input"
      );
    }
    await libav.ff_write_multi(oc, pkt, job.packets, true);
    await libav.av_write_trailer(oc);
    await libav.av_packet_free_js(pkt);
    await libav.ff_free_muxer(oc, pb);
    for (const ptr of job.codecparPtrs) {
      try {
        await libav.avcodec_parameters_free_js(ptr);
      } catch {
      }
    }
    for (const ptr of job.codecCtxPtrs) {
      try {
        await libav.avcodec_free_context_js(ptr);
      } catch {
      }
    }
    await libav.unlinkfsfhfile(job.outputFileName);
    const file = await job.outputFileHandle.getFile();
    const resultBlob = new Blob([file], { type: "video/mp4" });
    const result = {
      type: "MUX_RESULT",
      jobId: msg.jobId,
      resultBlob,
      sizeBytes: resultBlob.size,
      outputFileName: job.outputFileName
    };
    self.postMessage(result);
    finishJobKeepingOutputFile(msg.jobId, job);
  } catch (err) {
    postError(msg.jobId, err);
  }
}
function handleAbort(msg) {
  const job = jobs.get(msg.jobId);
  if (!job) return;
  job.aborted = true;
  void cleanupJob(msg.jobId, job);
}
function finishJobKeepingOutputFile(jobId, job) {
  try {
    job.libav?.terminate();
  } catch {
  }
  jobs.delete(jobId);
}
async function cleanupJob(jobId, job) {
  if (job.outputFileHandle && job.libav) {
    try {
      await job.libav.unlinkfsfhfile(job.outputFileName);
    } catch {
    }
  }
  finishJobKeepingOutputFile(jobId, job);
  if (job.outputFileHandle) {
    void navigator.storage.getDirectory().then((dir) => dir.removeEntry(job.outputFileName)).catch(() => {
    });
  }
}
async function ensureMuxerOpen(job, streamCtxs, codecpars) {
  const libav = job.libav;
  const dir = await navigator.storage.getDirectory();
  try {
    await dir.removeEntry(job.outputFileName);
  } catch {
  }
  job.outputFileHandle = await dir.getFileHandle(job.outputFileName, { create: true });
  await libav.mkfsfhfile(job.outputFileName, job.outputFileHandle);
  const [oc, , pb] = await libav.ff_init_muxer(
    { filename: job.outputFileName, open: true, codecpars },
    streamCtxs
  );
  const headerRet = await libav.avformat_write_header(oc, 0);
  if (headerRet < 0) throw new Error(`avformat_write_header failed (${headerRet})`);
  const pkt = await libav.av_packet_alloc();
  job.muxer = { oc, pb, pkt };
}
async function handleFmp4Segment(job, bytes) {
  const libav = job.libav;
  const combined = job.initSegment ? concatTwo(job.initSegment, bytes) : bytes;
  await libav.writeFile(FMP4_TEMP_NAME, combined);
  const [fmtCtx, streams] = await libav.ff_init_demuxer_file(FMP4_TEMP_NAME);
  try {
    if (streams.length === 0) {
      throw new Error("No streams found in fMP4 input");
    }
    if (!job.muxer) {
      const streamCtxs = streams.map((s) => [
        s.codecpar,
        s.time_base_num,
        s.time_base_den
      ]);
      await ensureMuxerOpen(job, streamCtxs, true);
    }
    const pkt = await libav.av_packet_alloc();
    try {
      const [, packetsByStream] = await libav.ff_read_frame_multi(fmtCtx, pkt, {});
      for (const [streamIndexStr, packets] of Object.entries(packetsByStream)) {
        const streamIndex = Number(streamIndexStr);
        for (const p of packets) {
          p.stream_index = streamIndex;
          job.packets.push(p);
        }
      }
    } finally {
      await libav.av_packet_free_js(pkt);
    }
  } finally {
    await libav.avformat_close_input_js(fmtCtx);
    await libav.unlink(FMP4_TEMP_NAME);
  }
}
function concatTwo(a, b) {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}
async function openTsMuxer(job, meta) {
  const libav = job.libav;
  const streamCtxs = [];
  let videoStreamIndex = -1;
  let audioStreamIndex = -1;
  if (meta.video) {
    const h264Desc = await libav.avcodec_descriptor_get_by_name("h264");
    const codecparPtr = await libav.avcodec_parameters_alloc();
    await libav.ff_copyin_codecpar(codecparPtr, {
      codec_id: await libav.AVCodecDescriptor_id(h264Desc),
      codec_type: await libav.AVCodecDescriptor_type(h264Desc),
      width: meta.video.width,
      height: meta.video.height,
      extradata: meta.video.avcDecoderConfig
    });
    job.codecparPtrs.push(codecparPtr);
    const ctxPtr = await libav.avcodec_alloc_context3(0);
    await libav.avcodec_parameters_to_context(ctxPtr, codecparPtr);
    job.codecCtxPtrs.push(ctxPtr);
    videoStreamIndex = streamCtxs.length;
    streamCtxs.push([ctxPtr, 1, OUTPUT_TIME_BASE_DEN]);
  }
  if (meta.audio) {
    const aacDesc = await libav.avcodec_descriptor_get_by_name("aac");
    const codecparPtr = await libav.avcodec_parameters_alloc();
    await libav.ff_copyin_codecpar(codecparPtr, {
      codec_id: await libav.AVCodecDescriptor_id(aacDesc),
      codec_type: await libav.AVCodecDescriptor_type(aacDesc),
      sample_rate: meta.audio.sampleRate,
      channels: meta.audio.channels,
      extradata: meta.audio.audioSpecificConfig
    });
    job.codecparPtrs.push(codecparPtr);
    const ctxPtr = await libav.avcodec_alloc_context3(0);
    await libav.avcodec_parameters_to_context(ctxPtr, codecparPtr);
    await libav.AVCodecContext_frame_size_s(ctxPtr, AAC_LC_SAMPLES_PER_FRAME);
    job.codecCtxPtrs.push(ctxPtr);
    audioStreamIndex = streamCtxs.length;
    streamCtxs.push([ctxPtr, 1, OUTPUT_TIME_BASE_DEN]);
  }
  await ensureMuxerOpen(job, streamCtxs, false);
  if (meta.video) {
    for (const s of job.videoSamples) {
      job.packets.push({
        data: s.data,
        pts: s.pts,
        dts: s.dts,
        stream_index: videoStreamIndex,
        flags: s.keyframe ? 1 : 0,
        // AV_PKT_FLAG_KEY = 1
        time_base_num: 1,
        time_base_den: OUTPUT_TIME_BASE_DEN
      });
    }
  }
  if (meta.audio) {
    for (const s of job.audioSamples) {
      job.packets.push({
        data: s.data,
        pts: s.pts,
        dts: s.pts,
        stream_index: audioStreamIndex,
        flags: 1,
        // every AAC frame is independently decodable
        time_base_num: 1,
        time_base_den: OUTPUT_TIME_BASE_DEN
      });
    }
  }
  job.videoSamples = [];
  job.audioSamples = [];
}
async function postError(jobId, err) {
  const job = jobs.get(jobId);
  if (job) await cleanupJob(jobId, job);
  const msg = {
    type: "MUX_ERROR",
    jobId,
    message: describeError(err)
  };
  self.postMessage(msg);
}
function describeError(err) {
  if (err instanceof DOMException && err.name === "QuotaExceededError") {
    return "Not enough free disk space to complete this download";
  }
  return err instanceof Error ? err.message : String(err);
}
//# sourceMappingURL=mux-worker.js.map
