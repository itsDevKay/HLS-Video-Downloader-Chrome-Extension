/**
 * AAC ADTS parsing + AudioSpecificConfig (ASC) construction.
 *
 * HLS audio elementary streams are ADTS-framed AAC. MP4's "mp4a" sample
 * format stores raw AAC access units (no ADTS header) plus a 2-byte(+)
 * AudioSpecificConfig in the esds box — this is exactly what ffmpeg's
 * `aac_adtstoasc` bitstream filter does when muxing AAC into MP4. We do the
 * same transform ourselves here since we're hand-rolling the demux/package
 * step instead of using ffmpeg's TS demuxer (see ts-demuxer.ts header).
 *
 * ADTS header layout (7 bytes, no CRC — protection_absent=1, the
 * overwhelmingly common case for HLS):
 *   byte0:   syncword[11:4]                          0xFF
 *   byte1:   syncword[3:0]=1111, ID(1), layer(2), protection_absent(1)
 *   byte2:   profile(2), sampling_frequency_index(4), private_bit(1), channel_config[2](1)
 *   byte3:   channel_config[1:0](2), original_copy(1), home(1), copyright_id_bit(1),
 *            copyright_id_start(1), frame_length[12:11](2)
 *   byte4:   frame_length[10:3]
 *   byte5:   frame_length[2:0](3), buffer_fullness[10:6](5)
 *   byte6:   buffer_fullness[5:0](6), number_of_raw_data_blocks_in_frame-1(2)
 */

export interface AacConfig {
  /** MPEG-4 Audio Object Type (2 = AAC LC, the common HLS case). */
  audioObjectType: number;
  samplingFrequencyIndex: number;
  sampleRate: number;
  channelConfiguration: number;
}

export interface AdtsFrame {
  /** Raw AAC payload, ADTS header stripped — this is the MP4 sample body. */
  data: Uint8Array;
  /** Byte length of header+payload consumed from the source buffer. */
  frameLength: number;
}

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000,
  11025, 8000, 7350,
];

/** True if `buf` at `offset` looks like the start of an ADTS frame. */
export function isAdtsSyncWord(buf: Uint8Array, offset: number): boolean {
  return (
    offset + 7 <= buf.length &&
    buf[offset] === 0xff &&
    (buf[offset + 1]! & 0xf6) === 0xf0 // syncword high bits + layer=00; ID bit (0x08) ignored
  );
}

export function parseAdtsHeaderConfig(buf: Uint8Array, offset: number): AacConfig {
  const profile = (buf[offset + 2]! >> 6) & 0x03; // 0=Main,1=LC,2=SSR,3=LTP
  const samplingFrequencyIndex = (buf[offset + 2]! >> 2) & 0x0f;
  const channelConfiguration =
    ((buf[offset + 2]! & 0x01) << 2) | ((buf[offset + 3]! >> 6) & 0x03);
  return {
    audioObjectType: profile + 1,
    samplingFrequencyIndex,
    sampleRate: SAMPLE_RATES[samplingFrequencyIndex] ?? 48000,
    channelConfiguration,
  };
}

/**
 * Split a buffer of one-or-more back-to-back ADTS frames (as found in a
 * single PES payload) into individual raw-AAC frames.
 */
export function splitAdtsFrames(buf: Uint8Array): AdtsFrame[] {
  const frames: AdtsFrame[] = [];
  let offset = 0;

  while (offset + 7 <= buf.length) {
    if (!isAdtsSyncWord(buf, offset)) break; // stop at first non-ADTS byte (malformed tail)

    const protectionAbsent = buf[offset + 1]! & 0x01;
    const headerLength = protectionAbsent ? 7 : 9;
    const frameLength =
      ((buf[offset + 3]! & 0x03) << 11) |
      (buf[offset + 4]! << 3) |
      ((buf[offset + 5]! >> 5) & 0x07);

    if (frameLength < headerLength || offset + frameLength > buf.length) break; // truncated

    frames.push({
      data: buf.slice(offset + headerLength, offset + frameLength),
      frameLength,
    });
    offset += frameLength;
  }

  return frames;
}

/**
 * Build a 2-byte AudioSpecificConfig for the basic AAC-LC case (no SBR/PS,
 * no extension — matches what ffmpeg's aac_adtstoasc produces for plain
 * ADTS input):
 *   audioObjectType(5) samplingFrequencyIndex(4) channelConfiguration(4)
 *   frameLengthFlag(1)=0 dependsOnCoreCoder(1)=0 extensionFlag(1)=0
 */
export function buildAudioSpecificConfig(config: AacConfig): Uint8Array {
  const b0 =
    ((config.audioObjectType & 0x1f) << 3) |
    ((config.samplingFrequencyIndex & 0x0f) >> 1);
  const b1 =
    ((config.samplingFrequencyIndex & 0x01) << 7) |
    ((config.channelConfiguration & 0x0f) << 3);
  return new Uint8Array([b0, b1]);
}
