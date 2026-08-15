# Project Spec: HLS (.m3u8) Downloader Chrome Extension

**Audience:** This document is written to be handed to an AI coding agent (or a human developer) with no other context, as a complete build brief. It contains scope, architecture, file layout, external dependencies, data schemas, UI behavior, and acceptance criteria.

---

## 1. Purpose

Build a Chrome Extension (Manifest V3) that:

1. Detects HLS playlists (`.m3u8`) requested by the active tab.
2. Lets the user pick one and download it.
3. Fetches all the video/audio segments referenced by that playlist.
4. Uses **libav.js** (a WebAssembly build of FFmpeg/libav) running in a Web Worker to remux those segments into a single standard `.mp4` file, entirely client-side.
5. Saves the resulting file to disk via the `chrome.downloads` API.

This is a **generic HLS downloader** — it works on the `.m3u8` URL and standard HLS playlist syntax only. It does **not** contain per-website scraping/reverse-engineering logic for specific platforms (YouTube, Vimeo, Bilibili, etc.). If a site obfuscates or DRM-protects its manifest such that a plain `.m3u8` URL isn't observable or fetchable, that site is out of scope — do not build workarounds for DRM or per-site page-script injection to defeat protections.

---

## 2. Scope

### In scope
- Detecting `.m3u8` network requests made by the current tab (any site).
- Parsing HLS **master playlists** (variant streams) and **media playlists** (segment lists), per RFC 8216.
- Handling both VOD (finite, `#EXT-X-ENDLIST` present) and capturing a bounded window of **live** playlists (see §9).
- Fetching `.ts` / fMP4 (`.m4s`) segments over HTTP(S), including relative and absolute URI resolution.
- Supporting AES-128 segment encryption when the key is fetchable over plain HTTP(S) (`#EXT-X-KEY` with `METHOD=AES-128`), decrypting client-side via the Web Crypto API before muxing.
- Remuxing H.264 video + AAC/MP3 audio segments into `.mp4` without re-encoding (fast path).
- A popup UI showing captured playlists, per-item download progress, and a history of completed downloads.
- Configurable download concurrency and output filename template.

### Out of scope (explicitly do not build)
- Any DRM circumvention (Widevine, PlayReady, FairPlay).
- Per-site injected scripts that extract stream URLs from a page's internal JS state.
- Video re-encoding / transcoding to other codecs (only remux the fast path; see §10 for the re-encode fallback decision).
- Downloading anything other than what the target playlist itself references.

---

## 3. High-Level Architecture

```
┌─────────────────────┐
│  Background Service  │  webRequest.onBeforeRequest → detects *.m3u8 GET
│  Worker (MV3)         │  requests, stores metadata in chrome.storage.local
└─────────┬────────────┘
          │ chrome.runtime messaging
┌─────────▼────────────┐
│  Popup UI             │  Lists captured playlists. On "Download":
│  (popup.html/js)      │  sends { url, tabId } to the Download Orchestrator
└─────────┬────────────┘
          │
┌─────────▼──────────────────────────────────────────────┐
│  Download Orchestrator (runs in an offscreen document    │
│  or dedicated background module — see §6.3)              │
│  1. Fetch + parse playlist (master → pick variant)       │
│  2. Fetch segments (bounded concurrency, retries)         │
│  3. Decrypt segments if AES-128 key present                │
│  4. Hand raw segment bytes to the Mux Worker               │
└─────────┬────────────────────────────────────────────────┘
          │ postMessage (transferable ArrayBuffers)
┌─────────▼────────────┐
│  Mux Worker            │  Dedicated Web Worker running libav.js.
│  (mux-worker.js)      │  Remuxes concatenated segments into one .mp4
└─────────┬────────────┘
          │ postMessage (final Blob/ArrayBuffer)
┌─────────▼────────────┐
│  chrome.downloads.download() │ Saves the final .mp4 to disk
└───────────────────────┘
```

---

## 4. Tech Stack

| Layer | Choice | Notes |
|---|---|---|
| Extension platform | Chrome Manifest V3 | Service worker background, no persistent background page |
| Language | TypeScript | Compiled to ES2020+ JS |
| Bundler | esbuild (or Vite) | Must support bundling Web Workers and copying `.wasm`/`.mjs` assets as static files — do not attempt to inline `.wasm` as base64 |
| HLS parsing | Hand-rolled parser OR `hls-parser` / `m3u8-parser` npm package | Either is fine; must support master + media playlists, `#EXT-X-KEY`, `#EXT-X-BYTERANGE`, `#EXT-X-MAP` (fMP4 init segments) |
| Muxing | **libav.js** (github.com/Yahweasel/libav.js) | See §10 for exact variant and integration details |
| Storage | `chrome.storage.local` | Captured playlist list + download history |
| UI | Plain HTML/CSS/JS or a lightweight framework (Preact) | Keep the popup bundle small; MV3 popups have a short-lived execution context |

---

## 5. Manifest.json

```json
{
  "manifest_version": 3,
  "name": "HLS Downloader",
  "version": "0.1.0",
  "description": "Detects .m3u8 streams and downloads them as a single MP4 using WebAssembly FFmpeg (libav.js).",
  "permissions": [
    "webRequest",
    "storage",
    "downloads",
    "tabs",
    "offscreen"
  ],
  "host_permissions": ["<all_urls>"],
  "background": {
    "service_worker": "background.js",
    "type": "module"
  },
  "action": {
    "default_popup": "popup.html",
    "default_title": "HLS Downloader"
  },
  "content_security_policy": {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"
  },
  "icons": { "128": "icons/icon-128.png" }
}
```

**Permission justifications** (include this reasoning in code comments — Chrome Web Store review will ask for it):
- `webRequest` + `<all_urls>`: required to observe `.m3u8` GET requests across arbitrary sites.
- `downloads`: required to save the final `.mp4` to disk.
- `storage`: persist captured playlist list and download history.
- `offscreen`: MV3 service workers cannot run heavy CPU work or hold large buffers reliably long-term; use an **offscreen document** as the host for the Download Orchestrator + Mux Worker (see §6.3). This keeps large in-memory segment buffers out of the service worker, which Chrome can kill at any time.

---

## 6. Components

### 6.1 Background Service Worker (`background.js`)
Responsibilities:
- `chrome.webRequest.onBeforeRequest` listener, filtered to `method === "GET"` and `url` containing `.m3u8`.
- De-duplicate by URL (a live playlist re-fetches every few seconds — update `lastSeen` + `count`, don't spam a list).
- Persist entries to `chrome.storage.local` under key `capturedPlaylists`, capped at last 200 entries.
- Relay messages between popup and the offscreen document (`chrome.runtime.sendMessage` / `chrome.offscreen` lifecycle management — create the offscreen document on demand, don't keep it alive when idle).

**Data schema — `capturedPlaylists` entry:**
```ts
interface CapturedPlaylist {
  id: string;            // requestId-timestamp
  url: string;
  tabId: number;
  tabTitle: string;
  tabUrl: string;
  firstSeen: number;     // epoch ms
  lastSeen: number;
  count: number;         // times re-requested
}
```

### 6.2 Popup UI (`popup.html`, `popup.ts`)
- Lists `capturedPlaylists`, newest-first, same UX pattern as: URL (truncated, monospace), source tab, relative timestamp, re-request count badge.
- Each row has a **Download** button (not click-to-copy — this project actually downloads).
- Clicking Download:
  1. Sends `{ type: "START_DOWNLOAD", url, suggestedName }` to the background worker.
  2. Background worker ensures the offscreen document exists, forwards the message.
  3. Popup subscribes to progress messages (`{ type: "DOWNLOAD_PROGRESS", id, phase, percent }`) and renders an inline progress bar per row. Phases: `fetching-playlist → fetching-segments (n/total) → decrypting → muxing → saving → done | error`.
- A **History** tab/section showing completed downloads (filename, size, timestamp, source URL) — persisted to `chrome.storage.local` under `downloadHistory`.
- Settings panel (can be a simple inline section, no separate page needed):
  - Max concurrent segment fetches (default 6).
  - Filename template (default `{tabTitle}-{timestamp}.mp4`, sanitized for filesystem-illegal characters).
  - Variant selection strategy for master playlists: `highest-bandwidth` (default) or `prompt-user` (show a resolution/bitrate picker before downloading).

### 6.3 Download Orchestrator (`offscreen/orchestrator.ts`, hosted in an offscreen document)
Why an offscreen document: it provides a persistent DOM-having context (unlike the service worker) that can hold large ArrayBuffers and run a long download without being killed mid-transfer, while still not being a visible window.

Steps:
1. **Fetch the playlist** at the given URL (`fetch()`, respect redirects).
2. **Parse it.** If it's a **master playlist** (contains `#EXT-X-STREAM-INF`), select a variant per the configured strategy and fetch *that* media playlist next.
3. **Resolve segment URIs** against the playlist's own URL (handle relative paths, `..`, and query-string-only playlists).
4. **Handle `#EXT-X-KEY`** (AES-128): fetch the key URI once, cache it, decrypt each segment with Web Crypto (`AES-CBC`, IV = segment sequence number if `IV` attribute absent, per RFC 8216 §5.2).
5. **Fetch segments** with bounded concurrency (configurable, default 6), retry each up to 3 times with exponential backoff, preserve original order when reassembling.
6. **Live playlist handling** (see §9): if no `#EXT-X-ENDLIST`, poll the media playlist on its target duration interval, append newly-appeared segments, and let the user manually click "Stop & Save" to finalize — do not attempt infinite capture.
7. Stream/transfer completed segment buffers to the **Mux Worker** incrementally (don't wait for every segment before starting muxing — see §10.3) via `postMessage` with `Transferable` `ArrayBuffer`s to avoid copies.
8. On mux completion, receive the final `Blob`/`ArrayBuffer`, hand off to `chrome.downloads.download()` via an object URL.
9. Report progress back to the popup at each phase transition and on a throttled interval during segment fetching (e.g., every 250ms, not every segment, to avoid message-passing overhead).

### 6.4 Mux Worker (`workers/mux-worker.ts`)
A dedicated Web Worker (not a service worker) that loads libav.js and performs the actual container remux. See §10 for full integration detail. High-level responsibilities only here:
- Initialize a libav.js instance once per download job.
- Accept segment buffers in order via `postMessage`.
- Write them to libav's virtual filesystem (or use its streaming input API if the chosen libav.js build supports it).
- Run an ffmpeg-equivalent remux command: copy video+audio streams into an MP4 container without re-encoding.
- Read the resulting file back out of the virtual filesystem and post it back as a `Transferable`.
- Clean up (free the libav instance / virtual FS) after each job — do not accumulate memory across multiple downloads in the same worker lifetime; recycle or terminate+recreate the worker between jobs if libav.js's API doesn't cleanly reset.

---

## 7. Storage Schema (`chrome.storage.local`)

```ts
{
  capturedPlaylists: CapturedPlaylist[],   // see §6.1
  downloadHistory: Array<{
    id: string;
    filename: string;
    sourceUrl: string;
    sizeBytes: number;
    completedAt: number;
    durationMs: number;   // wall-clock time the download+mux took
  }>,
  settings: {
    maxConcurrentFetches: number;   // default 6
    filenameTemplate: string;       // default "{tabTitle}-{timestamp}.mp4"
    variantStrategy: "highest-bandwidth" | "prompt-user";
  }
}
```

---

## 8. HLS Parsing Requirements

Must correctly handle, at minimum:
- `#EXTM3U`, `#EXT-X-VERSION`
- `#EXT-X-STREAM-INF` (master playlist variants — parse `BANDWIDTH`, `RESOLUTION`, `CODECS`)
- `#EXTINF` (segment duration)
- `#EXT-X-BYTERANGE` (partial-file segments — must issue `Range:` HTTP headers accordingly)
- `#EXT-X-KEY` (`METHOD=NONE|AES-128`, `URI`, `IV`)
- `#EXT-X-MAP` (fMP4 initialization segment — must be fetched once and prepended before the first media segment when muxing fMP4-based streams)
- `#EXT-X-ENDLIST` (presence = VOD; absence = live)
- `#EXT-X-TARGETDURATION` (used for live poll interval)
- `#EXT-X-DISCONTINUITY` (should be tolerated; note it in logs, don't crash)

Codec support target: **H.264 video + AAC or MP3 audio only** for v1 (matches the libav.js build variant named in §10). If `CODECS` on a variant indicates HEVC/AV1/Opus/etc., either skip that variant (master playlist case) or surface a clear "unsupported codec" error to the user (media playlist case) rather than attempting to mux and failing silently.

---

## 9. Live Stream Handling

Live (no `#EXT-X-ENDLIST`) playlists are explicitly a **secondary, bounded feature**:
- On starting a "download" of a live playlist, begin polling and buffering segments as they appear.
- Show a running duration/size counter in the UI instead of a percent-complete progress bar.
- Provide an explicit **"Stop & Save"** action that finalizes whatever has been captured so far into an MP4.
- Do not attempt unbounded background capture — if the popup/offscreen document context is torn down, the in-progress capture is lost; document this limitation in the UI (a small note: "Keep this tab open while capturing a live stream").

---

## 10. libav.js Integration

### 10.1 Source
Use the **official, independently-sourced libav.js** project — do not extract or reuse a `.wasm` binary from any other extension or product:
- Repository: `https://github.com/Yahweasel/libav.js`
- Distribution: available via npm (`npm install @libav.js/variant-webcodecs` or the base `libav.js` package, depending on which published variant is used) or by building from source using their provided build scripts.
- License: libav.js and its underlying FFmpeg/libav build are distributed under **LGPL** (verify the exact variant's license file at build time — some variants bundle GPL-only codecs). Because this project only needs **H.264 decode-passthrough + AAC/MP3 passthrough + MP4 muxing** (no re-encoding, no GPL-only codecs like x264 encode), prefer/select the smallest **LGPL-clean** variant that includes an MP4 muxer and H.264/AAC "copy" support. **Do not select a GPL variant** unless the project's own license is updated to be GPL-compatible — flag this decision explicitly rather than picking silently.
- Ship the required attribution/license file (`LICENSE-libav.js` or similar) in the extension package per LGPL requirements.

### 10.2 Build/Variant Selection
libav.js publishes multiple prebuilt variants (different codec sets) to keep bundle size down. The agent building this should:
1. Check the current list of published variants in the libav.js repo/npm packages.
2. Select (or build via their `Makefile`/build script) a variant whose codec list includes: MP4 (`mov,mp4,m4a,3gp,3g2,mj2`) muxer/demuxer, H.264 parser, AAC parser, MP3 parser. A muxing-only / stream-copy variant is sufficient — full decode/encode support is not required for the remux-only v1 scope.
3. Record the exact variant name/version chosen in the repo's README so it's reproducible.

### 10.3 Runtime Integration
- Load libav.js inside the dedicated Mux Worker (`workers/mux-worker.ts`), not in the popup or service worker — `wasm-unsafe-eval` CSP and heavy memory use belong in an isolated worker context.
- Use libav.js's `LibAV.LibAV({...})` factory (async) to get an instance per job.
- Prefer libav.js's **streaming/incremental** file API if the chosen variant exposes one (write segment chunks as they arrive rather than requiring the entire file assembled in memory first) — this matters for long VOD files and live captures. If only the classic virtual-FS (`writeFile`) API is available in the chosen variant, fall back to buffering segments in the orchestrator and writing the fully-concatenated `.ts`/fMP4 stream to the virtual FS in one shot before invoking the mux command.
- Command equivalent to run (conceptually, via libav.js's `ffmpeg()`-style call or its lower-level muxer API — check current libav.js API surface, it has changed across versions):
  ```
  ffmpeg -i input.ts -c copy -movflags +faststart output.mp4
  ```
  i.e., **stream copy** (no re-encode) into an MP4 container with `faststart` for immediate playability.
- Fallback path: if stream-copy muxing fails (e.g., timestamp discontinuities from `#EXT-X-DISCONTINUITY` segments that don't remux cleanly), surface a clear error to the user rather than silently attempting a full re-encode — re-encoding is out of scope for v1 (it's CPU-heavy and a reasonable v2 feature, not a v1 requirement).

---

## 11. Error Handling & Edge Cases (must handle explicitly, not just "try/catch and log")

| Case | Required behavior |
|---|---|
| Playlist fetch returns non-200 / CORS failure | Show "Couldn't fetch playlist (reason)" in the row, allow retry |
| Master playlist with no variant matching supported codecs | Show "No supported video/audio track found" |
| Segment fetch fails after retries | Abort the job, report which segment index failed, allow retry-from-start (v1 doesn't need resume) |
| AES-128 key fetch fails | Abort with "Couldn't fetch decryption key" |
| Mux Worker throws / wasm crashes | Catch in orchestrator, report "Muxing failed", terminate and recreate the worker for the next job |
| User closes popup mid-download | Download must continue since it runs in the offscreen document, not the popup; on reopening the popup, re-render current progress from state held in the background/offscreen context |
| Very large streams (multi-GB) | Mux Worker demuxes one segment at a time (never buffers/concatenates the whole stream) and streams the muxed output to an `OPFS` (Origin Private File System) file via libav.js's `mkfsfhfile` device instead of holding it in libav's 2 GiB-capped WASM heap — see workers/mux-worker.ts header. A generous hard cap (16 GB source bytes) still applies as a safety net, reported as a clean error rather than a raw crash. |

---

## 12. Testing Plan

1. **Unit tests** for the HLS parser against fixture `.m3u8` files covering every tag in §8 (use RFC 8216's own example playlists as a starting fixture set).
2. **Integration tests** against public, ToS-friendly test HLS streams meant for player/tooling testing, e.g.:
   - Mux Test Streams (`https://test-streams.mux.dev/`)
   - Bitmovin's public demo HLS streams
   - Apple's own HLS example streams (developer.apple.com HLS examples)
3. **Manual test matrix**: VOD single-variant, VOD multi-variant (master playlist), AES-128 encrypted VOD, live stream with Stop & Save, a stream using fMP4 segments (`#EXT-X-MAP`).
4. **Do not** test against arbitrary third-party production sites' DRM or ToS-restricted streams as part of this project's test suite.

---

## 13. Build & Repo Layout

```
hls-downloader/
├── manifest.json
├── src/
│   ├── background.ts
│   ├── popup/
│   │   ├── popup.html
│   │   ├── popup.ts
│   │   └── popup.css
│   ├── offscreen/
│   │   ├── offscreen.html
│   │   └── orchestrator.ts
│   ├── workers/
│   │   └── mux-worker.ts
│   ├── lib/
│   │   ├── hls-parser.ts
│   │   ├── aes128.ts
│   │   └── filename.ts
│   └── types.ts
├── vendor/
│   └── libav/              # built or downloaded libav.js variant (.mjs + .wasm)
├── icons/
├── LICENSE
├── LICENSE-libav.js        # LGPL attribution for the vendored build
├── package.json
├── tsconfig.json
├── build.js                 # esbuild config
└── README.md                 # includes the libav.js variant name/version used
```

Build tooling requirements:
- `npm run build` → produces an unpacked `dist/` folder loadable via `chrome://extensions` → Load unpacked.
- `npm run test` → runs unit tests (parser, filename sanitizer, AES helper).
- Bundler must copy `vendor/libav/*.wasm` and `*.mjs` as static assets (not bundled/inlined) and reference them by extension-relative URL at runtime.

---

## 14. Milestones (suggested build order)

1. Scaffold manifest, background worker, popup shell; get `.m3u8` capture list working (no download yet).
2. HLS parser + unit tests against fixtures.
3. Segment fetcher (VOD, no encryption) → verify raw concatenated `.ts` plays in VLC before touching libav.js at all.
4. Integrate libav.js in the Mux Worker; get a VOD stream-copy remux to `.mp4` working end-to-end.
5. Wire up `chrome.downloads.download()` and the full popup progress UI.
6. Add AES-128 decryption support.
7. Add master-playlist variant selection UI.
8. Add live-stream capture + Stop & Save.
9. Polish: filename templating, download history, settings panel, error states from §11.

---

## 15. Acceptance Criteria

- [ ] Loading the unpacked extension and visiting a page with an HLS stream populates the popup with the detected `.m3u8` URL.
- [ ] Clicking Download on a VOD stream produces a playable `.mp4` file saved via the browser's normal download flow.
- [ ] A multi-variant master playlist correctly downloads the highest-bandwidth variant by default.
- [ ] An AES-128 encrypted test stream downloads and plays correctly (audio+video in sync).
- [ ] A live test stream can be captured for at least 30 seconds and finalized via Stop & Save into a playable file.
- [ ] All permissions in the manifest are justified in code comments per §5.
- [ ] `LICENSE-libav.js` is present and the README states the exact libav.js variant/version vendored.
- [ ] No per-site injected scripts, no DRM circumvention code, anywhere in the repo.

---

## 16. References

- HLS spec: RFC 8216 — `https://datatracker.ietf.org/doc/html/rfc8216`
- libav.js: `https://github.com/Yahweasel/libav.js`
- Chrome Extensions MV3 docs: `https://developer.chrome.com/docs/extensions/mv3/`
- `chrome.offscreen` API: `https://developer.chrome.com/docs/extensions/reference/api/offscreen`
- Public test streams: `https://test-streams.mux.dev/`
