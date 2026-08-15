/**
 * H.264 Annex-B parsing + AVCC repackaging + avcC box construction.
 *
 * TS video elementary streams carry H.264 as Annex-B (NAL units delimited
 * by 00 00 01 / 00 00 00 01 start codes). MP4's "avc1" sample format instead
 * length-prefixes each NAL unit (4-byte big-endian length, no start code),
 * and stores the SPS/PPS once in an avcC box (ISO/IEC 14496-15
 * AVCDecoderConfigurationRecord) rather than per-frame. This module does
 * that repackaging — the same transform ffmpeg's `h264_mp4toannexb`
 * bitstream filter does in reverse (annexb->mp4 is actually the simpler
 * direction: NAL boundaries are already known from Annex-B parsing, we're
 * just changing the delimiter and relocating parameter sets).
 *
 * NAL unit types referenced here (ITU-T H.264 §7.4.1):
 *   1 = non-IDR slice, 5 = IDR slice, 6 = SEI, 7 = SPS, 8 = PPS, 9 = AUD
 */

export interface NalUnit {
  type: number;
  /** NAL bytes starting at the NAL header byte (start code stripped). Emulation-prevention bytes are left intact — MP4 stores the same RBSP bytes, just re-delimited. */
  data: Uint8Array;
}

export interface AvcAccessUnit {
  /** AVCC-packaged sample: each NAL prefixed with a 4-byte big-endian length. */
  data: Uint8Array;
  keyframe: boolean;
  sps: Uint8Array[];
  pps: Uint8Array[];
}

/** Split one Annex-B buffer (typically one PES payload / access unit) into NAL units. */
export function splitAnnexBToNalUnits(buf: Uint8Array): NalUnit[] {
  const starts: number[] = [];
  let i = 0;
  while (i < buf.length - 2) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push(i + 3);
      i += 3;
    } else {
      i++;
    }
  }

  const nals: NalUnit[] = [];
  for (let n = 0; n < starts.length; n++) {
    let start = starts[n]!;
    let end = n + 1 < starts.length ? starts[n + 1]! - 3 : buf.length;
    // A 4-byte start code (00 00 00 01) leaves a trailing 0x00 that belongs
    // to the *previous* NAL's start code, not this one's end.
    while (end > start && buf[end - 1] === 0) end--;
    if (end <= start) continue;
    const type = buf[start]! & 0x1f;
    nals.push({ type, data: buf.slice(start, end) });
  }
  return nals;
}

/**
 * Build one AVCC access unit from parsed NALs: strips SPS(7)/PPS(8)/AUD(9)
 * (parameter sets live in avcC, not per-sample; AUD is optional/redundant
 * once container-level framing exists) and length-prefixes everything else.
 * Also returns any SPS/PPS found, so the caller can (re)build avcC if the
 * parameter sets changed (rare mid-stream, but HLS allows it). Called once
 * per access unit as PES units are parsed incrementally (one HLS segment at
 * a time via IncrementalTsDemuxer), not in a final batch loop over the whole
 * stream — see ts-demuxer.ts.
 */
export function packageAccessUnit(nals: NalUnit[]): AvcAccessUnit {
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  const sampleNals: NalUnit[] = [];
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

/**
 * Build an AVCDecoderConfigurationRecord (avcC) per ISO/IEC 14496-15.
 * Uses the first SPS for profile/compat/level bytes, per the common case
 * of a single active parameter-set pair.
 */
export function buildAvcDecoderConfigurationRecord(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
): Uint8Array {
  if (spsList.length === 0) {
    throw new Error("Cannot build avcC: no SPS available");
  }
  const sps = spsList[0]!;

  const parts: number[] = [
    1, // configurationVersion
    sps[1]!, // AVCProfileIndication
    sps[2]!, // profile_compatibility
    sps[3]!, // AVCLevelIndication
    0xff, // reserved(6)=111111 + lengthSizeMinusOne(2)=11 -> 4-byte NAL lengths
    0xe0 | (spsList.length & 0x1f), // reserved(3)=111 + numOfSPS(5)
  ];

  const bytes: number[] = [...parts];
  for (const s of spsList) {
    bytes.push((s.length >> 8) & 0xff, s.length & 0xff);
    for (const b of s) bytes.push(b);
  }
  bytes.push(ppsList.length & 0xff);
  for (const p of ppsList) {
    bytes.push((p.length >> 8) & 0xff, p.length & 0xff);
    for (const b of p) bytes.push(b);
  }

  return new Uint8Array(bytes);
}

// ---------------------------------------------------------------------------
// Minimal SPS bit parsing — just enough for width/height, which the MP4
// muxer needs for the video track header. Follows ITU-T H.264 §7.3.2.1.1.
// ---------------------------------------------------------------------------

class BitReader {
  private pos = 0; // bit position
  constructor(private bytes: Uint8Array) {}

  private byteAt(i: number): number {
    return this.bytes[i] ?? 0;
  }

  readBit(): number {
    const byte = this.byteAt(this.pos >> 3);
    const bit = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return bit;
  }

  readBits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit();
    return v >>> 0;
  }

  /** Exp-Golomb unsigned. */
  readUE(): number {
    let leadingZeros = 0;
    while (this.readBit() === 0 && leadingZeros < 32) leadingZeros++;
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }

  /** Exp-Golomb signed. */
  readSE(): number {
    const v = this.readUE();
    return v % 2 === 0 ? -(v >> 1) : (v + 1) >> 1;
  }
}

/** Strip emulation-prevention bytes (00 00 03 -> 00 00) before bit-parsing RBSP. */
function stripEmulationPrevention(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeroRun = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i]!;
    if (zeroRun >= 2 && b === 3 && i + 1 < nal.length && nal[i + 1]! <= 3) {
      zeroRun = 0;
      continue; // drop the emulation-prevention byte
    }
    out.push(b);
    zeroRun = b === 0 ? zeroRun + 1 : 0;
  }
  return new Uint8Array(out);
}

export interface SpsDimensions {
  width: number;
  height: number;
  profileIdc: number;
  levelIdc: number;
}

/**
 * Best-effort SPS dimension parse. Returns null rather than throwing on
 * anything unexpected — width/height are used for informational MP4 track
 * metadata, not required for the stream-copy path to function, so a parse
 * miss shouldn't abort the whole download.
 */
export function parseSpsDimensions(spsNal: Uint8Array): SpsDimensions | null {
  try {
    // spsNal includes the 1-byte NAL header; RBSP parsing starts after it.
    const rbsp = stripEmulationPrevention(spsNal.slice(1));
    const r = new BitReader(rbsp);

    const profileIdc = r.readBits(8);
    r.readBits(8); // constraint flags + reserved
    const levelIdc = r.readBits(8);
    r.readUE(); // seq_parameter_set_id

    const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (HIGH_PROFILES.has(profileIdc)) {
      const chromaFormatIdc = r.readUE();
      if (chromaFormatIdc === 3) r.readBit(); // separate_colour_plane_flag
      r.readUE(); // bit_depth_luma_minus8
      r.readUE(); // bit_depth_chroma_minus8
      r.readBit(); // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresent = r.readBit();
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const present = r.readBit();
          if (present) skipScalingList(r, i < 6 ? 16 : 64);
        }
      }
    }

    r.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = r.readUE();
    if (picOrderCntType === 0) {
      r.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      r.readBit(); // delta_pic_order_always_zero_flag
      r.readSE(); // offset_for_non_ref_pic
      r.readSE(); // offset_for_top_to_bottom_field
      const numRefFrames = r.readUE();
      for (let i = 0; i < numRefFrames; i++) r.readSE();
    }
    r.readUE(); // max_num_ref_frames
    r.readBit(); // gaps_in_frame_num_value_allowed_flag

    const picWidthInMbsMinus1 = r.readUE();
    const picHeightInMapUnitsMinus1 = r.readUE();
    const frameMbsOnlyFlag = r.readBit();
    if (!frameMbsOnlyFlag) r.readBit(); // mb_adaptive_frame_field_flag
    r.readBit(); // direct_8x8_inference_flag

    let cropLeft = 0,
      cropRight = 0,
      cropTop = 0,
      cropBottom = 0;
    const frameCroppingFlag = r.readBit();
    if (frameCroppingFlag) {
      cropLeft = r.readUE();
      cropRight = r.readUE();
      cropTop = r.readUE();
      cropBottom = r.readUE();
    }

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * 2;
    const heightMul = frameMbsOnlyFlag ? 1 : 2;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * 2 * heightMul;

    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    return { width, height, profileIdc, levelIdc };
  } catch {
    return null;
  }
}

function skipScalingList(r: BitReader, size: number): void {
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
