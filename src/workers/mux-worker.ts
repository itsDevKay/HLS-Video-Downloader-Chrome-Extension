/**
 * Mux Worker (dedicated Web Worker, NOT a service worker).
 *
 * Remuxes an ordered stream of segment buffers into a single MP4 via
 * stream-copy (no re-encode), per spec §10.
 *
 * ## Why this doesn't use ffmpeg's CLI frontend
 *
 * The original plan (per spec §10.2/§10.3) was to use a "-cli" libav.js
 * variant's high-level `ffmpeg(...args)` command wrapper — a real
 * `ffmpeg -i in -c copy out.mp4` equivalent. That broke in practice:
 * `@libav.js/variant-default-cli` (the only "-cli" variant readily available)
 * turned out to be compiled with `--disable-everything` and only
 * opus/flac/wav/webm/matroska/ogg support — no MP4 muxer, no MPEG-TS
 * demuxer, no H.264/AAC. Probing every currently-published
 * `@libav.js/variant-*` package directly (via av_find_input_format /
 * avformat_alloc_output_context2_js, not docs) turned up NONE that support
 * MPEG-TS demuxing — the format real `.ts` HLS segments use. Building a
 * custom libav.js variant from source was judged too heavy for this
 * project's scope.
 *
 * ## What we do instead
 *
 * Vendored build: **@libav.js/variant-webcodecs** (confirmed to have an MP4
 * muxer AND demuxer, plus H.264/AAC parsers — but no MPEG-TS demuxer and no
 * `ffmpeg()` CLI wrapper, only the low-level avformat/avcodec bindings).
 *
 *   - For **fMP4** segments (`#EXT-X-MAP` present): each segment is demuxed
 *     via libav's mov demuxer *individually* (as `[initSegment, segment]`)
 *     and its packets copied straight into libav's mp4 muxer.
 *   - For **raw `.ts`** segments (the common case): MPEG-TS demuxing isn't
 *     available in any prebuilt libav.js variant, so `../lib/ts-demuxer.ts`
 *     does it in plain TypeScript, incrementally, one segment at a time
 *     (PAT/PMT → PES → H.264 Annex-B / AAC ADTS extraction — the same
 *     approach hls.js's own remuxer uses). The resulting elementary-stream
 *     samples (AVCC video, raw AAC audio) are handed to libav.js's
 *     low-level muxer API (`ff_copyin_codecpar` + `ff_init_muxer` +
 *     `ff_write_multi`) to produce the MP4 container.
 *
 * ## Why segments are demuxed one at a time, and output streams to OPFS
 *
 * The vendored libav.js WASM build hard-caps its linear memory at 2 GiB —
 * this is a fixed Emscripten heap limit, not something JS-side buffer
 * management can work around. Handing libav.js a whole multi-GB stream in
 * one `writeFile`/`readFile` call (the original v1 approach: concatenate
 * every segment into one buffer, then demux/mux that whole buffer) blows
 * both a JS-side `RangeError: Array buffer allocation failed` on the
 * concatenation itself *and* that 2 GiB WASM ceiling on the libav side.
 *
 * So: fMP4 segments are demuxed individually (each a small, bounded
 * `writeFile` of just `initSegment + oneSegment`, immediately `unlink`ed);
 * `.ts` segments are fed through `IncrementalTsDemuxer.pushChunk()`, which
 * carries PES/PID state across segments without ever buffering the whole
 * stream. Extracted packets accumulate as small per-sample buffers (never
 * one giant contiguous allocation) until `MUX_FINALIZE`, at which point a
 * single `ff_write_multi` call writes them all — but the *output* MP4 is
 * streamed out via `libav.mkfsfhfile()` into an Origin Private File System
 * (OPFS) file instead of accumulating in libav's MEMFS and being read back
 * with `readFile()`, which would itself hit the 2 GiB WASM ceiling on large
 * outputs. `mkfsfhfile()` is a real API on this vendored build (confirmed
 * by inspecting vendor/libav/libav-*.wasm.mjs, not assumed from docs): it
 * wires libav's muxer writes straight to a `FileSystemSyncAccessHandle`,
 * including the small backward seek `av_write_trailer` needs to patch the
 * `mdat` box's size.
 *
 * Both codec IDs and media types are looked up dynamically via
 * `avcodec_descriptor_get_by_name` rather than hardcoded, so this isn't
 * pinned to a specific libavcodec enum ordering.
 *
 * API surface used here was confirmed by direct instantiation + probing
 * against the vendored build (not assumed from docs) — see
 * scripts/vendor-libav.js and README for the exact version pinned. Re-check
 * this file's assumptions against
 * node_modules/@libav.js/variant-webcodecs/dist/libav.types.d.ts on any
 * version bump (spec §10.3's warning about API drift across libav.js
 * releases applies here too).
 */

import {
  IncrementalTsDemuxer,
  type AudioSample,
  type DemuxedTsMeta,
  type VideoSample,
} from "../lib/ts-demuxer";
import type {
  MuxAbortMessage,
  MuxFinalizeMessage,
  MuxInitMessage,
  MuxSegmentMessage,
  MuxWorkerInboundMessage,
  MuxWorkerOutboundMessage,
} from "../types";

// @ts-expect-error - no bundled ES module type declarations for the copied runtime asset
import LibAVModule from "../../vendor/libav/libav.mjs";

const LibAVFactory: (opts: Record<string, unknown>) => Promise<LibAVInstance> = (
  LibAVModule as { LibAV: (opts: Record<string, unknown>) => Promise<LibAVInstance> }
).LibAV;

// A 90kHz timebase matches MPEG-TS's native PTS/DTS clock, so no rescale is
// needed for the TS path; it's also a fine, standard choice for the fMP4
// path's declared output stream timebase.
const OUTPUT_TIME_BASE_DEN = 90000;

// AAC-LC's fixed samples-per-frame — this repo only supports AAC-LC (no
// HE-AAC/SBR), same constant already used for PTS math in
// ../lib/ts-demuxer.ts's handleAudioPes(). The mp4 muxer requires this on
// the output AVCodecContext (see openTsMuxer) to build the stts table.
const AAC_LC_SAMPLES_PER_FRAME = 1024;

// Generous upper bound, comfortably above realistic multi-GB VOD/live-capture
// sizes. Not the mechanism that makes large downloads work (that's the
// per-segment/OPFS streaming above) — just a clean failure for genuinely
// pathological jobs instead of an obscure crash deep in the pipeline.
const MAX_SOURCE_BYTES = 16 * 1024 ** 3; // 16 GiB

const FMP4_TEMP_NAME = "seg.mp4";

interface Ptr {
  // Branding only — these are opaque WASM heap pointers (plain numbers).
  readonly __ptr: unique symbol;
}
type WasmPtr = number & Ptr;

interface CodecparInit {
  codec_id: number;
  codec_type: number;
  format?: number;
  width?: number;
  height?: number;
  sample_rate?: number;
  channels?: number;
  extradata?: Uint8Array;
}

interface AvPacketLike {
  data: Uint8Array;
  pts: number;
  dts: number;
  stream_index: number;
  flags: number;
  time_base_num: number;
  time_base_den: number;
}

interface DemuxedStreamInfo {
  codecpar: WasmPtr;
  time_base_num: number;
  time_base_den: number;
}

interface LibAVInstance {
  writeFile(name: string, data: Uint8Array): Promise<Uint8Array>;
  unlink(name: string): Promise<void>;

  mkfsfhfile(name: string, fsfh: FileSystemFileHandle): Promise<void>;
  unlinkfsfhfile(name: string): Promise<void>;

  avcodec_descriptor_get_by_name(name: string): Promise<WasmPtr>;
  AVCodecDescriptor_id(desc: WasmPtr): Promise<number>;
  AVCodecDescriptor_type(desc: WasmPtr): Promise<number>;

  avcodec_parameters_alloc(): Promise<WasmPtr>;
  avcodec_parameters_free_js(ptr: WasmPtr): Promise<void>;
  ff_copyin_codecpar(ptr: WasmPtr, init: CodecparInit): Promise<void>;

  avcodec_alloc_context3(codec: number): Promise<WasmPtr>;
  avcodec_parameters_to_context(ctx: WasmPtr, par: WasmPtr): Promise<number>;
  avcodec_free_context_js(ptr: WasmPtr): Promise<void>;
  AVCodecContext_frame_size_s(ptr: WasmPtr, val: number): Promise<void>;

  ff_init_muxer(
    opts: { filename: string; open: boolean; codecpars: boolean },
    streamCtxs: Array<[WasmPtr, number, number]>,
  ): Promise<[WasmPtr, WasmPtr, WasmPtr, WasmPtr[]]>;
  ff_free_muxer(oc: WasmPtr, pb: WasmPtr): Promise<void>;
  avformat_write_header(oc: WasmPtr, opts: number): Promise<number>;
  av_write_trailer(oc: WasmPtr): Promise<number>;

  av_packet_alloc(): Promise<WasmPtr>;
  av_packet_free_js(pkt: WasmPtr): Promise<void>;
  ff_write_multi(
    oc: WasmPtr,
    pkt: WasmPtr,
    packets: AvPacketLike[],
    interleave: boolean,
  ): Promise<void>;

  ff_init_demuxer_file(
    filename: string,
  ): Promise<[WasmPtr, DemuxedStreamInfo[]]>;
  ff_read_frame_multi(
    fmtCtx: WasmPtr,
    pkt: WasmPtr,
    opts?: Record<string, unknown>,
  ): Promise<[number, Record<number, AvPacketLike[]>]>;
  avformat_close_input_js(fmtCtx: WasmPtr): Promise<void>;

  terminate(): void;
}

interface MuxerHandles {
  oc: WasmPtr;
  pb: WasmPtr;
  pkt: WasmPtr;
}

interface JobState {
  isFmp4: boolean;
  initSegment: Uint8Array | null;
  libav: LibAVInstance | null;
  aborted: boolean;

  // .ts path only: carries PAT/PMT/PES state across segments.
  tsDemuxer: IncrementalTsDemuxer | null;
  videoSamples: VideoSample[];
  audioSamples: AudioSample[];

  // Extracted packets, ready for a single ff_write_multi call at finalize.
  // Bounded per-sample buffers, never one contiguous whole-stream allocation.
  packets: AvPacketLike[];
  muxer: MuxerHandles | null;
  codecparPtrs: WasmPtr[]; // only populated on the .ts path (see openTsMuxer)
  codecCtxPtrs: WasmPtr[]; // only populated on the .ts path (see openTsMuxer)

  outputFileName: string;
  outputFileHandle: FileSystemFileHandle | null;

  bytesIngested: number;
}

const jobs = new Map<string, JobState>();

self.onmessage = async (event: MessageEvent<MuxWorkerInboundMessage>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "MUX_INIT":
        await handleInit(msg);
        break;
      case "MUX_SEGMENT":
        // Awaited so segments are demuxed strictly in arrival order — the
        // orchestrator already sends them in sequence order (see
        // downloadVodSegments in offscreen/orchestrator.ts), and both the
        // .ts PES state machine and per-segment fMP4 demux depend on that.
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

async function handleInit(msg: MuxInitMessage): Promise<void> {
  const job: JobState = {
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
    bytesIngested: 0,
  };

  if (!msg.isFmp4) {
    const demuxer = new IncrementalTsDemuxer();
    demuxer.onVideoSample = (s) => job.videoSamples.push(s);
    demuxer.onAudioSample = (s) => job.audioSamples.push(s);
    job.tsDemuxer = demuxer;
  }

  jobs.set(msg.jobId, job);
  // One libav instance per job (spec §6.4): terminate and recreate between
  // jobs rather than accumulating memory in this worker's lifetime.
  job.libav = await LibAVFactory({ noworker: true });
}

async function handleSegment(msg: MuxSegmentMessage): Promise<void> {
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
      `This stream is too large to download (exceeds the ${(MAX_SOURCE_BYTES / 1024 ** 3).toFixed(0)} GB limit)`,
    );
  }

  if (job.isFmp4) {
    await handleFmp4Segment(job, bytes);
  } else {
    job.tsDemuxer!.pushChunk(bytes);
  }
}

async function handleFinalize(msg: MuxFinalizeMessage): Promise<void> {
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
      const meta = job.tsDemuxer!.finish();
      if (!meta.video && !meta.audio) {
        throw new Error("No supported video/audio track found (expected H.264 video and/or AAC audio)");
      }
      await openTsMuxer(job, meta);
    }

    const libav = job.libav;
    const { oc, pb, pkt } = job.muxer!;

    job.packets.sort((a, b) => a.dts - b.dts);
    if (job.packets.length === 0) {
      throw new Error(
        job.isFmp4 ? "fMP4 input produced no packets to remux" : "No samples extracted from MPEG-TS input",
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
        /* best-effort cleanup */
      }
    }
    for (const ptr of job.codecCtxPtrs) {
      try {
        await libav.avcodec_free_context_js(ptr);
      } catch {
        /* best-effort cleanup */
      }
    }

    // Closes the OPFS sync access handle, flushing everything written via
    // mkfsfhfile() to the real file.
    await libav.unlinkfsfhfile(job.outputFileName);
    const file = await job.outputFileHandle!.getFile();
    // Wrapping a Blob around an existing Blob/File is a lazy reference in
    // browsers, not a byte copy — cheap even for a multi-GB file — but
    // getFile() itself doesn't carry a MIME type, so set one here.
    const resultBlob = new Blob([file], { type: "video/mp4" });

    const result: MuxWorkerOutboundMessage = {
      type: "MUX_RESULT",
      jobId: msg.jobId,
      resultBlob,
      sizeBytes: resultBlob.size,
      outputFileName: job.outputFileName,
    };
    (self as unknown as Worker).postMessage(result);

    // The orchestrator now owns the OPFS file's lifetime — it deletes it
    // once the real save outcome is known (see saveResult in
    // offscreen/orchestrator.ts). Deleting it here, right after posting,
    // would race the (much slower) worker -> orchestrator -> background ->
    // chrome.downloads round trip and delete the file before Chrome's
    // download manager ever reads it.
    finishJobKeepingOutputFile(msg.jobId, job);
  } catch (err) {
    // No MUX_RESULT was posted, so no one else will ever reference this
    // job's OPFS file — safe (and necessary) to delete it now.
    postError(msg.jobId, err);
  }
}

function handleAbort(msg: MuxAbortMessage): void {
  const job = jobs.get(msg.jobId);
  if (!job) return;
  job.aborted = true;
  void cleanupJob(msg.jobId, job);
}

/** Success path only: releases the libav instance but leaves the OPFS output file in place — see handleFinalize. */
function finishJobKeepingOutputFile(jobId: string, job: JobState): void {
  try {
    job.libav?.terminate();
  } catch {
    // already gone, fine
  }
  jobs.delete(jobId);
}

/**
 * Error/abort paths: closes the OPFS sync access handle (if one was ever
 * opened, via mkfsfhfile in ensureMuxerOpen) before terminating libav, then
 * deletes the job's OPFS output file. Closing the handle first matters — a
 * same-jobId RETRY_DOWNLOAD reopens this exact OPFS path, and OPFS refuses
 * both createSyncAccessHandle() and createWritable() while a prior handle on
 * the same file is still open.
 */
async function cleanupJob(jobId: string, job: JobState): Promise<void> {
  if (job.outputFileHandle && job.libav) {
    try {
      await job.libav.unlinkfsfhfile(job.outputFileName);
    } catch {
      // never opened, or already closed — fine
    }
  }
  finishJobKeepingOutputFile(jobId, job);
  if (job.outputFileHandle) {
    void navigator.storage
      .getDirectory()
      .then((dir) => dir.removeEntry(job.outputFileName))
      .catch(() => {
        // best-effort: a leftover OPFS file from a crashed/aborted job just
        // wastes quota until the browser reclaims it, not fatal.
      });
  }
}

// ---------------------------------------------------------------------------
// Muxer setup, shared by both paths — opened once per job, as soon as
// codecpar is known (first segment for fMP4; after the full .ts parse,
// since HLS allows parameter sets to change mid-stream and the original
// batch semantics used whichever SPS/PPS were seen last).
// ---------------------------------------------------------------------------

async function ensureMuxerOpen(
  job: JobState,
  streamCtxs: Array<[WasmPtr, number, number]>,
  codecpars: boolean,
): Promise<void> {
  const libav = job.libav!;
  const dir = await navigator.storage.getDirectory();
  // RETRY_DOWNLOAD reuses the same jobId (see orchestrator.ts), so a prior
  // crashed/aborted run could have left a stale file at this exact path —
  // getFileHandle(..., {create: true}) reuses an existing file rather than
  // truncating it, so remove any leftover first to guarantee an empty file.
  try {
    await dir.removeEntry(job.outputFileName);
  } catch {
    // didn't exist — the common case
  }
  job.outputFileHandle = await dir.getFileHandle(job.outputFileName, { create: true });
  await libav.mkfsfhfile(job.outputFileName, job.outputFileHandle);

  const [oc, , pb] = await libav.ff_init_muxer(
    { filename: job.outputFileName, open: true, codecpars },
    streamCtxs,
  );

  const headerRet = await libav.avformat_write_header(oc, 0);
  if (headerRet < 0) throw new Error(`avformat_write_header failed (${headerRet})`);

  const pkt = await libav.av_packet_alloc();
  job.muxer = { oc, pb, pkt };
}

// ---------------------------------------------------------------------------
// fMP4 path: true remux via libav's mov demuxer + mp4 muxer, one segment
// (plus the init segment) at a time.
// ---------------------------------------------------------------------------

async function handleFmp4Segment(job: JobState, bytes: Uint8Array): Promise<void> {
  const libav = job.libav!;
  const combined = job.initSegment ? concatTwo(job.initSegment, bytes) : bytes;
  await libav.writeFile(FMP4_TEMP_NAME, combined);

  const [fmtCtx, streams] = await libav.ff_init_demuxer_file(FMP4_TEMP_NAME);
  try {
    if (streams.length === 0) {
      throw new Error("No streams found in fMP4 input");
    }

    if (!job.muxer) {
      const streamCtxs: Array<[WasmPtr, number, number]> = streams.map((s) => [
        s.codecpar,
        s.time_base_num,
        s.time_base_den,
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

function concatTwo(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

// ---------------------------------------------------------------------------
// .ts path: hand-rolled incremental TS demux (../lib/ts-demuxer.ts) + libav
// low-level mux. Samples are collected as they're parsed (see handleInit's
// onVideoSample/onAudioSample wiring); the muxer opens here, once finish()
// gives us the final avcC/ASC, then all packets are written in one call.
// ---------------------------------------------------------------------------

async function openTsMuxer(job: JobState, meta: DemuxedTsMeta): Promise<void> {
  const libav = job.libav!;
  const streamCtxs: Array<[WasmPtr, number, number]> = [];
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
      extradata: meta.video.avcDecoderConfig,
    });
    job.codecparPtrs.push(codecparPtr);

    // Routed through an AVCodecContext (see audio branch below for why —
    // frame_size can't be set on AVCodecParameters directly) so both streams
    // go through ff_init_muxer's codecpars:false path uniformly.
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
      extradata: meta.audio.audioSpecificConfig,
    });
    job.codecparPtrs.push(codecparPtr);

    // libav.js's CodecParameters JS struct has no frame_size field (and
    // there's no AVCodecParameters_frame_size_s setter either) — it's only
    // settable on an AVCodecContext. The mp4 muxer requires it for AAC to
    // build the stts sample-duration table (missing it throws "codec frame
    // size is not set" from avformat_write_header). Convert codecpar ->
    // context, set frame_size, then let ff_init_muxer's codecpars:false path
    // convert context -> the real output stream's codecpar via ffmpeg's own
    // avcodec_parameters_from_context (which does copy frame_size).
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
        flags: s.keyframe ? 1 : 0, // AV_PKT_FLAG_KEY = 1
        time_base_num: 1,
        time_base_den: OUTPUT_TIME_BASE_DEN,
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
        flags: 1, // every AAC frame is independently decodable
        time_base_num: 1,
        time_base_den: OUTPUT_TIME_BASE_DEN,
      });
    }
  }
  // Not needed past this point — drop the references now rather than at GC.
  job.videoSamples = [];
  job.audioSamples = [];
}

// ---------------------------------------------------------------------------

async function postError(jobId: string, err: unknown): Promise<void> {
  // Cleanup runs before the message is posted: the orchestrator terminates
  // this worker as soon as it sees MUX_ERROR, so if a same-jobId retry is
  // going to reopen this job's OPFS file, the sync access handle needs to
  // already be closed by then (see cleanupJob).
  const job = jobs.get(jobId);
  if (job) await cleanupJob(jobId, job);
  const msg: MuxWorkerOutboundMessage = {
    type: "MUX_ERROR",
    jobId,
    message: describeError(err),
  };
  (self as unknown as Worker).postMessage(msg);
}

function describeError(err: unknown): string {
  if (err instanceof DOMException && err.name === "QuotaExceededError") {
    return "Not enough free disk space to complete this download";
  }
  return err instanceof Error ? err.message : String(err);
}
