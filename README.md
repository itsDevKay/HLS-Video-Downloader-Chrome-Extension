# HLS Downloader

A Chrome Extension (Manifest V3) that detects `.m3u8` (HLS) streams played
by the active tab and downloads them as a single standard `.mp4` file,
remuxed entirely client-side via WebAssembly FFmpeg (libav.js) — no server,
no re-encoding, no per-site scraping.

This is a **generic** HLS downloader: it works against standard HLS
manifest syntax (RFC 8216) on any site. It does not contain per-website
reverse-engineering logic and does not attempt to defeat DRM.

## Status

Milestones 1–7 from the build spec are implemented:

- [x] `.m3u8` capture (background service worker + popup list)
- [x] HLS parser (master + media playlists, byte ranges, AES-128 keys, fMP4 `#EXT-X-MAP`, discontinuities)
- [x] Segment fetcher (bounded concurrency, retry w/ backoff, ordered hand-off)
- [x] MPEG-TS remux to MP4 — **verified against a real ffmpeg-generated `.ts` file**: hand-rolled TS demuxer (see "libav.js variant" below for why) → libav.js MP4 muxer → output confirmed via `ffprobe` (correct codecs/resolution/duration/frame counts) and an actual decode pass (`ffmpeg -i output.mp4 -f null -`, exit 0, extracted a real decoded video frame)
- [x] fMP4 remux to MP4 (`#EXT-X-MAP` streams) — implemented via libav.js's documented demux/mux primitives, typechecks and builds cleanly, but **not yet runtime-verified** against a real fMP4 test fixture (no ready fixture on hand this session — worth doing before relying on this path)
- [x] `chrome.downloads` wiring + popup progress UI
- [x] AES-128 segment decryption (Web Crypto)
- [x] Master-playlist variant selection (automatic highest-bandwidth, or prompt-user picker)
- [x] Live-stream capture + Stop & Save
- [x] Clear-history and clear-streams-list buttons, real save-outcome tracking (chrome.downloads.onChanged, not just "the API call didn't throw"), "Show in folder"/"Open" actions, and an optional Save-As prompt (settings.promptForSaveLocation)
- [ ] Extended polish (history filtering/search, settings validation UX)
- [ ] Automated test suite (unit tests for the parser, filename sanitizer, AES helper, TS demuxer — intentionally left for last per project scope; the TS demuxer verification above was a manual one-off check, not a checked-in test)

### The libav.js / MPEG-TS situation (read this before touching the mux pipeline)

The original plan was ffmpeg's CLI frontend via a "-cli" libav.js variant
(`ffmpeg -i in -c copy out.mp4`). That broke: the only "-cli" variant
available (`@libav.js/variant-default-cli`) turned out to be compiled with
`--disable-everything` and no MP4/H.264/AAC/MPEG-TS support at all.
Probing every currently-published `@libav.js/variant-*` package directly
(not from docs — via `av_find_input_format`/`avformat_alloc_output_context2_js`)
found **none** with an MPEG-TS demuxer, which real `.ts` HLS segments need.

Current approach: `@libav.js/variant-webcodecs` (has an MP4 muxer+demuxer
and H.264/AAC parsers, confirmed by direct probing) handles the MP4 side.
For `.ts` segments, `src/lib/ts-demuxer.ts` does the MPEG-TS parsing
ourselves in plain TypeScript (PAT/PMT → PES → H.264 Annex-B / AAC ADTS
extraction) — the same overall approach hls.js's own remuxer uses — and
hands libav.js only the elementary-stream samples to mux, via its
low-level `ff_copyin_codecpar`/`ff_init_muxer`/`ff_write_multi` API. See
`src/workers/mux-worker.ts`'s header comment for the full account.

## Getting started

```bash
npm install        # also vendors the libav.js build into /vendor/libav (postinstall)
npm run build       # -> dist/
```

Then in Chrome: `chrome://extensions` → enable **Developer mode** → **Load
unpacked** → select the `dist/` folder.

`npm run build:watch` rebuilds on file changes (esbuild watch mode); reload
the extension from `chrome://extensions` after each rebuild to pick up
background/offscreen/worker changes (the popup reloads itself each time
it's reopened).

## Architecture

```
Background Service Worker (MV3)        <- chrome.webRequest capture, storage,
        |  chrome.runtime messaging       offscreen document lifecycle
        v
Popup UI (popup.html/ts)               <- streams list, progress, history, settings
        |
        v
Offscreen Document (orchestrator.ts)   <- fetch/parse playlist, fetch+decrypt
        |  postMessage (Transferable)     segments, drive the Mux Worker
        v
Mux Worker (mux-worker.ts)             <- libav.js, stream-copy remux to MP4
        |
        v
chrome.downloads.download()
```

See `PROJECT_SPEC.md` (the original build brief) for full rationale behind
each component, message schema, and error-handling requirements.

## libav.js variant

This project vendors **`@libav.js/variant-webcodecs`** (official
[Yahweasel/libav.js](https://github.com/Yahweasel/libav.js), npm scope
`@libav.js`), pinned at version **6.9.8** (build tag `6.9.8.1-webcodecs`).

This was a second choice, not the first — see "The libav.js / MPEG-TS
situation" above for the full story of why the originally-planned `-cli`
variant (which exposes a real `ffmpeg -i ... -c copy ...` command frontend)
doesn't work for this project: no currently-published libav.js variant,
`-cli` or otherwise, includes the MPEG-TS demuxer that real `.ts` HLS
segments need.

Why `variant-webcodecs` specifically:
- Confirmed (by direct instantiation + probing `av_find_input_format` /
  `avformat_alloc_output_context2_js`, not from docs) to have both an MP4
  **muxer and demuxer**, which covers the fMP4 (`#EXT-X-MAP`) remux path
  entirely within libav.js.
- It does **not** have a `ffmpeg()` CLI wrapper or an MPEG-TS demuxer —
  so for `.ts` segments, `src/lib/ts-demuxer.ts` does the MPEG-TS→elementary-stream
  extraction in plain TypeScript, and only the MP4 *muxing* (via
  `ff_copyin_codecpar`/`ff_init_muxer`/`ff_write_multi`) is delegated to
  libav.js. Codec IDs are looked up dynamically via
  `avcodec_descriptor_get_by_name` rather than hardcoded.
- Published directly under the official `@libav.js` npm scope from the
  upstream project (not a third-party fork), which matters for
  supply-chain provenance on a build artifact this project doesn't audit
  line-by-line.
- License: LGPL-2.1. See `LICENSE-libav.js` for the attribution notice and
  the LGPL compliance note re: what must ship before a Chrome Web Store
  submission.

To bump the vendored version: edit the `@libav.js/variant-webcodecs`
entry in `package.json`, run `npm install`, then `npm run vendor:libav`
(also runs automatically as `postinstall`). **Re-verify the API surface
against `node_modules/@libav.js/variant-webcodecs/dist/libav.types.d.ts`
after any bump** — libav.js's API has changed across releases historically,
and `src/workers/mux-worker.ts` documents exactly which low-level calls it
depends on (`LibAV()`, `avcodec_parameters_alloc`, `ff_copyin_codecpar`,
`ff_init_muxer`, `ff_write_multi`, `ff_init_demuxer_file`,
`ff_read_frame_multi`, `terminate()`). If a bump ever adds MPEG-TS demuxer
support to this variant, `src/lib/ts-demuxer.ts` could be retired in favor
of libav.js doing that parsing too — worth checking on future bumps.

## Repo layout

```
hls-downloader/
├── manifest.json
├── src/
│   ├── background.ts              # webRequest capture, offscreen lifecycle, message relay
│   ├── types.ts                   # shared types + messaging protocol
│   ├── popup/                     # popup UI (streams list, history, settings)
│   ├── offscreen/                 # Download Orchestrator (fetch/parse/decrypt pipeline)
│   ├── workers/                   # Mux Worker (libav.js integration)
│   └── lib/                       # hls-parser, aes128, filename
├── vendor/libav/                  # vendored libav.js build (populated by scripts/vendor-libav.js)
├── scripts/vendor-libav.js        # reproducible libav.js vendoring step
├── icons/
├── build.js                       # esbuild config
├── LICENSE                        # this project's own code (MIT)
└── LICENSE-libav.js               # LGPL attribution for the vendored build
```

## Permissions

Justified in code comments in `src/background.ts` and `manifest.json`:
`webRequest` + `<all_urls>` (observe `.m3u8` requests), `downloads` (save
the final file), `storage` (captured list / history / settings),
`tabs` (source tab title for filenames), `offscreen` (persistent context
for the download pipeline, since MV3 service workers are ephemeral).

## Explicitly out of scope

- DRM circumvention (Widevine, PlayReady, FairPlay)
- Per-site injected scripts to extract stream URLs from page JS state
- Video re-encoding / transcoding (stream-copy only in v1)
- Anything the target playlist itself doesn't reference

## Testing

Not yet implemented — planned per spec §12: unit tests for the HLS parser
against RFC 8216 fixture playlists, and manual testing against
`https://test-streams.mux.dev/` and similar ToS-friendly public test
streams (VOD single/multi-variant, AES-128 VOD, live + Stop & Save, fMP4).
