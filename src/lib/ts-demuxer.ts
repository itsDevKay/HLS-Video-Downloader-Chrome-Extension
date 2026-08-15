/**
 * Minimal MPEG-TS demuxer.
 *
 * Why this exists: none of the currently-published @libav.js/variant-*
 * builds include the MPEG-TS demuxer (confirmed by direct probing — see
 * workers/mux-worker.ts header). Since raw .ts segments are the most common
 * HLS media segment format, remuxing them requires either a custom
 * from-source libav.js build (heavy, impractical here) or parsing MPEG-TS
 * ourselves and handing libav.js only the MP4 *muxing* job. This module
 * does the latter — the same overall approach hls.js's own remuxer uses.
 *
 * Scope (matches what a stream-copy MP4 remux actually needs):
 *   - Single program (first PAT entry).
 *   - One H.264 video stream (stream_type 0x1B) and/or one AAC ADTS audio
 *     stream (stream_type 0x0F). Other codecs are surfaced as "unsupported"
 *     by the caller (see hls-parser's codec gating) before we ever get here.
 *   - PTS/DTS taken from PES headers at face value, no 33-bit wraparound
 *     handling — fine for VOD/typical live-capture durations (wraps every
 *     ~26.5h at 90kHz), documented as a known limitation.
 *
 * IncrementalTsDemuxer processes one HLS segment's bytes at a time via
 * pushChunk(), emitting each decoded sample through onVideoSample/
 * onAudioSample as soon as its PES unit completes, instead of buffering
 * every PES payload for the whole stream before building tracks. This keeps
 * per-job memory bounded to a few in-flight PES units rather than the whole
 * multi-GB stream (see mux-worker.ts for why that matters).
 */

import {
  buildAvcDecoderConfigurationRecord,
  packageAccessUnit,
  parseSpsDimensions,
  splitAnnexBToNalUnits,
} from "./avc";
import {
  buildAudioSpecificConfig,
  parseAdtsHeaderConfig,
  splitAdtsFrames,
  type AacConfig,
} from "./aac";

const TS_PACKET_SIZE = 188;
const SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC_ADTS = 0x0f;

export interface VideoSample {
  data: Uint8Array; // AVCC-packaged
  pts: number; // 90kHz ticks
  dts: number;
  keyframe: boolean;
}

export interface AudioSample {
  data: Uint8Array; // raw AAC, no ADTS header
  pts: number; // 90kHz ticks
}

export interface DemuxedTsMeta {
  video: {
    avcDecoderConfig: Uint8Array;
    width: number;
    height: number;
  } | null;
  audio: {
    audioSpecificConfig: Uint8Array;
    sampleRate: number;
    channels: number;
  } | null;
}

export interface DemuxedTsResult {
  video: (DemuxedTsMeta["video"] & { samples: VideoSample[] }) | null;
  audio: (DemuxedTsMeta["audio"] & { samples: AudioSample[] }) | null;
}

interface PesAccumulator {
  pid: number;
  chunks: Uint8Array[];
  totalLength: number;
}

export class TsDemuxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TsDemuxError";
  }
}

/**
 * Stateful MPEG-TS demuxer: feed segment bytes via pushChunk() in stream
 * order, then call finish() once all segments have been pushed.
 */
export class IncrementalTsDemuxer {
  onVideoSample: ((sample: VideoSample) => void) | null = null;
  onAudioSample: ((sample: AudioSample) => void) | null = null;

  private pmtPid: number | null = null;
  private videoPid: number | null = null;
  private audioPid: number | null = null;
  private readonly pesBuffers = new Map<number, PesAccumulator>();

  private sawFirstSync = false;
  private desynced = false;
  private carry: Uint8Array = new Uint8Array(0);

  private spsList: Uint8Array[] = [];
  private ppsList: Uint8Array[] = [];
  private dimensions: { width: number; height: number } | null = null;
  private videoSampleCount = 0;

  private audioConfig: AacConfig | null = null;
  private audioSampleCount = 0;

  pushChunk(chunk: Uint8Array): void {
    // Matches the original whole-buffer demuxer's behavior on an
    // unrecoverable resync failure: stop parsing and keep whatever was
    // already extracted, rather than risk misinterpreting an arbitrary
    // byte offset as packet-aligned on a later call.
    if (this.desynced) return;

    let data: Uint8Array;
    if (this.carry.length > 0) {
      data = new Uint8Array(this.carry.length + chunk.length);
      data.set(this.carry, 0);
      data.set(chunk, this.carry.length);
    } else {
      data = chunk;
    }
    this.carry = new Uint8Array(0);

    let offset: number;
    if (!this.sawFirstSync) {
      const startOffset = findFirstSyncByte(data);
      if (startOffset < 0) {
        // Not enough data yet to confirm 3 sync bytes 188 apart — wait for
        // more segments rather than treating this chunk as invalid.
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
        // Lost alignment (shouldn't happen with well-formed segments) — try
        // to resync by scanning forward rather than aborting the whole job.
        const resync = findFirstSyncByte(data, offset + 1);
        if (resync < 0) {
          // No valid resync point in the remaining bytes of this chunk —
          // give up rather than carrying an arbitrary, non-packet-aligned
          // tail into the next pushChunk() call.
          this.desynced = true;
          return;
        }
        offset = resync - TS_PACKET_SIZE; // loop increment will land us on resync
        continue;
      }

      const b1 = data[offset + 1]!;
      const b2 = data[offset + 2]!;
      const b3 = data[offset + 3]!;
      const transportErrorIndicator = (b1 & 0x80) !== 0;
      if (transportErrorIndicator) continue;

      const payloadUnitStart = (b1 & 0x40) !== 0;
      const pid = ((b1 & 0x1f) << 8) | b2;
      const adaptationFieldControl = (b3 >> 4) & 0x03;

      let payloadStart = offset + 4;
      if (adaptationFieldControl === 0) continue; // reserved, no payload
      if (adaptationFieldControl === 2) continue; // adaptation field only, no payload
      if (adaptationFieldControl === 3) {
        const adaptationLength = data[payloadStart] ?? 0;
        payloadStart += 1 + adaptationLength;
      }
      const payloadEnd = offset + TS_PACKET_SIZE;
      if (payloadStart >= payloadEnd) continue;

      if (pid === 0) {
        // PAT
        if (!payloadUnitStart) continue;
        const pointerField = data[payloadStart]!;
        const sectionStart = payloadStart + 1 + pointerField;
        this.pmtPid = parsePat(data, sectionStart, payloadEnd);
        continue;
      }

      if (this.pmtPid !== null && pid === this.pmtPid) {
        if (!payloadUnitStart) continue;
        const pointerField = data[payloadStart]!;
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
      if (!acc) continue; // payload before we've seen a PUSI for this PID
      const payload = data.slice(payloadStart, payloadEnd);
      acc.chunks.push(payload);
      acc.totalLength += payload.length;
    }

    // Trailing partial TS packet (<188 bytes) — carry into the next chunk.
    // This never grows beyond one TS packet, so it stays bounded regardless
    // of stream length.
    if (offset < data.length) this.carry = data.slice(offset);
  }

  /** Flush any still-open PES units and return the derived track metadata. */
  finish(): DemuxedTsMeta {
    if (!this.sawFirstSync) {
      throw new TsDemuxError("No MPEG-TS sync byte found — not a valid .ts stream");
    }
    if (this.videoPid !== null) this.flushPes(this.videoPid);
    if (this.audioPid !== null) this.flushPes(this.audioPid);

    const video =
      this.videoSampleCount > 0 && this.spsList.length > 0 && this.ppsList.length > 0
        ? {
            avcDecoderConfig: buildAvcDecoderConfigurationRecord(this.spsList, this.ppsList),
            width: this.dimensions?.width ?? 0,
            height: this.dimensions?.height ?? 0,
          }
        : null;

    const audio =
      this.audioSampleCount > 0 && this.audioConfig
        ? {
            audioSpecificConfig: buildAudioSpecificConfig(this.audioConfig),
            sampleRate: this.audioConfig.sampleRate,
            channels: this.audioConfig.channelConfiguration || 2,
          }
        : null;

    return { video, audio };
  }

  private flushPes(pid: number): void {
    const acc = this.pesBuffers.get(pid);
    if (!acc || acc.totalLength === 0) return;
    const combined = concatChunks(acc.chunks, acc.totalLength);
    acc.chunks = [];
    acc.totalLength = 0;
    if (pid === this.videoPid) this.handleVideoPes(combined);
    else if (pid === this.audioPid) this.handleAudioPes(combined);
  }

  private handleVideoPes(pesBuf: Uint8Array): void {
    const pes = parsePes(pesBuf);
    if (!pes) return;

    const nals = splitAnnexBToNalUnits(pes.payload);
    if (nals.length === 0) return;

    const packaged = packageAccessUnit(nals);
    if (packaged.sps.length > 0) {
      this.spsList = packaged.sps;
      const dims = parseSpsDimensions(packaged.sps[0]!);
      if (dims) this.dimensions = dims;
    }
    if (packaged.pps.length > 0) this.ppsList = packaged.pps;

    if (packaged.data.length === 0) return; // parameter-set-only PES (rare)

    this.videoSampleCount++;
    this.onVideoSample?.({
      data: packaged.data,
      pts: pes.pts,
      dts: pes.dts || pes.pts,
      keyframe: packaged.keyframe,
    });
  }

  private handleAudioPes(pesBuf: Uint8Array): void {
    const pes = parsePes(pesBuf);
    if (!pes) return;

    const frames = splitAdtsFrames(pes.payload);
    if (frames.length === 0) return;

    if (!this.audioConfig) {
      this.audioConfig = parseAdtsHeaderConfig(pes.payload, 0);
    }
    const sampleRate = this.audioConfig.sampleRate;
    const ticksPerFrame = (1024 / sampleRate) * 90000; // 90kHz timebase

    for (let i = 0; i < frames.length; i++) {
      this.audioSampleCount++;
      this.onAudioSample?.({
        data: frames[i]!.data,
        pts: pes.pts + i * ticksPerFrame,
      });
    }
  }
}

/**
 * Whole-buffer convenience wrapper around IncrementalTsDemuxer, kept for
 * callers (and tests) that have the entire .ts stream in memory already.
 * The real download pipeline uses IncrementalTsDemuxer directly via
 * pushChunk() per segment — see workers/mux-worker.ts.
 */
export function demuxMpegTs(buf: Uint8Array): DemuxedTsResult {
  const demuxer = new IncrementalTsDemuxer();
  const videoSamples: VideoSample[] = [];
  const audioSamples: AudioSample[] = [];
  demuxer.onVideoSample = (s) => videoSamples.push(s);
  demuxer.onAudioSample = (s) => audioSamples.push(s);
  demuxer.pushChunk(buf);
  const meta = demuxer.finish();

  return {
    video: meta.video ? { ...meta.video, samples: videoSamples } : null,
    audio: meta.audio ? { ...meta.audio, samples: audioSamples } : null,
  };
}

// ---------------------------------------------------------------------------
// PSI (PAT/PMT) parsing
// ---------------------------------------------------------------------------

function parsePat(buf: Uint8Array, sectionStart: number, sectionEnd: number): number | null {
  const tableId = buf[sectionStart];
  if (tableId !== 0x00) return null;
  const sectionLength = ((buf[sectionStart + 1]! & 0x0f) << 8) | buf[sectionStart + 2]!;
  const sectionEndActual = Math.min(sectionEnd, sectionStart + 3 + sectionLength);

  // Program table entries start at offset 8, each 4 bytes, last 4 bytes are CRC32.
  let offset = sectionStart + 8;
  while (offset + 4 <= sectionEndActual - 4) {
    const programNumber = (buf[offset]! << 8) | buf[offset + 1]!;
    const pid = ((buf[offset + 2]! & 0x1f) << 8) | buf[offset + 3]!;
    if (programNumber !== 0) return pid; // first non-network-PID program
    offset += 4;
  }
  return null;
}

function parsePmt(
  buf: Uint8Array,
  sectionStart: number,
  sectionEnd: number,
): { videoPid: number | null; audioPid: number | null } {
  let videoPid: number | null = null;
  let audioPid: number | null = null;

  const tableId = buf[sectionStart];
  if (tableId !== 0x02) return { videoPid, audioPid };
  const sectionLength = ((buf[sectionStart + 1]! & 0x0f) << 8) | buf[sectionStart + 2]!;
  const sectionEndActual = Math.min(sectionEnd, sectionStart + 3 + sectionLength);

  const programInfoLength =
    ((buf[sectionStart + 10]! & 0x0f) << 8) | buf[sectionStart + 11]!;
  let offset = sectionStart + 12 + programInfoLength;

  while (offset + 5 <= sectionEndActual - 4) {
    const streamType = buf[offset]!;
    const elementaryPid = ((buf[offset + 1]! & 0x1f) << 8) | buf[offset + 2]!;
    const esInfoLength = ((buf[offset + 3]! & 0x0f) << 8) | buf[offset + 4]!;

    if (streamType === STREAM_TYPE_H264 && videoPid === null) videoPid = elementaryPid;
    else if (streamType === STREAM_TYPE_AAC_ADTS && audioPid === null) audioPid = elementaryPid;

    offset += 5 + esInfoLength;
  }

  return { videoPid, audioPid };
}

// ---------------------------------------------------------------------------
// PES parsing
// ---------------------------------------------------------------------------

interface ParsedPes {
  pts: number;
  dts: number;
  payload: Uint8Array;
}

function parsePes(buf: Uint8Array): ParsedPes | null {
  if (buf.length < 9) return null;
  if (buf[0] !== 0x00 || buf[1] !== 0x00 || buf[2] !== 0x01) return null;

  const ptsDtsFlags = (buf[7]! >> 6) & 0x03;
  const headerDataLength = buf[8]!;
  const payloadStart = 9 + headerDataLength;
  if (payloadStart > buf.length) return null;

  let pts = 0;
  let dts = 0;
  if (ptsDtsFlags & 0x02) {
    pts = readTimestamp(buf, 9);
    dts = ptsDtsFlags & 0x01 ? readTimestamp(buf, 14) : pts;
  }

  return { pts, dts, payload: buf.slice(payloadStart) };
}

function readTimestamp(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  const b3 = buf[offset + 3]!;
  const b4 = buf[offset + 4]!;
  // 33-bit value split across the 5 bytes per ITU-T H.222.0 §2.4.3.6.
  // Use plain arithmetic (not bitwise ops, which truncate to 32 bits in JS)
  // since the full value exceeds 32 bits.
  const high = (b0 >> 1) & 0x07; // bits 32-30
  const mid = ((b1 << 7) | (b2 >> 1)) & 0x7fff; // bits 29-15
  const low = ((b3 << 7) | (b4 >> 1)) & 0x7fff; // bits 14-0
  return high * 2 ** 30 + mid * 2 ** 15 + low;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findFirstSyncByte(buf: Uint8Array, from = 0): number {
  // Require a run of 3 sync bytes 188 bytes apart to avoid false-positives
  // on 0x47 occurring incidentally in payload data.
  for (let i = from; i + TS_PACKET_SIZE * 2 < buf.length; i++) {
    if (
      buf[i] === SYNC_BYTE &&
      buf[i + TS_PACKET_SIZE] === SYNC_BYTE &&
      buf[i + TS_PACKET_SIZE * 2] === SYNC_BYTE
    ) {
      return i;
    }
  }
  return -1;
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
