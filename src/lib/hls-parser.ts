/**
 * Hand-rolled HLS (.m3u8) parser, per RFC 8216.
 *
 * Supports both master playlists (variant streams, §4.3.4) and media
 * playlists (segment lists, §4.3.2), plus the tags enumerated in spec §8:
 *   #EXTM3U, #EXT-X-VERSION, #EXT-X-STREAM-INF, #EXTINF, #EXT-X-BYTERANGE,
 *   #EXT-X-KEY, #EXT-X-MAP, #EXT-X-ENDLIST, #EXT-X-TARGETDURATION,
 *   #EXT-X-DISCONTINUITY, #EXT-X-MEDIA-SEQUENCE.
 *
 * Design notes:
 *  - All segment/key/map URIs are resolved to absolute URLs against the
 *    playlist's own URL at parse time, so downstream code never has to
 *    think about relative paths, "..", or query-string-only playlists.
 *  - #EXT-X-DISCONTINUITY is tolerated: it's recorded on the following
 *    segment (MediaSegment.discontinuity) but never throws.
 *  - Unknown/unsupported tags are ignored rather than causing a parse
 *    failure, since HLS is an evolving spec and playlists routinely carry
 *    tags (e.g. #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, #EXT-X-PROGRAM-DATE-TIME)
 *    that are irrelevant to a generic remux tool.
 */

import type {
  ByteRange,
  KeyInfo,
  MasterPlaylist,
  MediaPlaylist,
  MediaSegment,
  ParsedPlaylist,
  VariantStream,
} from "../types";

export class HlsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HlsParseError";
  }
}

/**
 * Parse raw .m3u8 text into either a MasterPlaylist or MediaPlaylist.
 * `playlistUrl` is required to resolve relative URIs found in the file.
 */
export function parsePlaylist(text: string, playlistUrl: string): ParsedPlaylist {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0 || lines[0] !== "#EXTM3U") {
    throw new HlsParseError("Not a valid HLS playlist: missing #EXTM3U header");
  }

  const isMaster = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"));
  return isMaster
    ? parseMasterPlaylist(lines, playlistUrl)
    : parseMediaPlaylist(lines, playlistUrl);
}

// ---------------------------------------------------------------------------
// Master playlist
// ---------------------------------------------------------------------------

function parseMasterPlaylist(lines: string[], playlistUrl: string): MasterPlaylist {
  const variants: VariantStream[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.startsWith("#EXT-X-STREAM-INF")) continue;

    const attrs = parseAttributeList(line.substring(line.indexOf(":") + 1));
    const uriLine = lines[i + 1];
    if (!uriLine || uriLine.startsWith("#")) {
      // Malformed: STREAM-INF must be immediately followed by a URI line.
      continue;
    }

    const bandwidth = Number(attrs.get("BANDWIDTH") ?? "0");
    const resolutionRaw = attrs.get("RESOLUTION");
    let resolution: VariantStream["resolution"];
    if (resolutionRaw) {
      const [w, h] = resolutionRaw.split("x").map(Number);
      if (w && h) resolution = { width: w, height: h };
    }

    variants.push({
      uri: resolveUrl(uriLine, playlistUrl),
      bandwidth,
      resolution,
      codecs: stripQuotes(attrs.get("CODECS")),
    });

    i++; // skip the URI line we just consumed
  }

  return { type: "master", variants };
}

// ---------------------------------------------------------------------------
// Media playlist
// ---------------------------------------------------------------------------

function parseMediaPlaylist(lines: string[], playlistUrl: string): MediaPlaylist {
  const segments: MediaSegment[] = [];

  let targetDuration = 0;
  let mediaSequenceStart = 0;
  let isLive = true;

  let pendingDuration: number | null = null;
  let pendingByteRange: ByteRange | null = null;
  let pendingDiscontinuity = false;
  let currentKey: KeyInfo | undefined;
  let currentMapUri: string | undefined;
  let sequenceNumber = 0;
  let lastByteRangeEnd = 0; // for offset-less #EXT-X-BYTERANGE on same URI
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
      currentMapUri = uri ? resolveUrl(uri, playlistUrl) : undefined;
    } else if (line.startsWith("#EXTINF")) {
      const rest = line.substring(line.indexOf(":") + 1);
      pendingDuration = Number(rest.split(",")[0]);
    } else if (line.startsWith("#EXT-X-BYTERANGE")) {
      pendingByteRange = parseByteRange(line, lastByteRangeEnd);
    } else if (!line.startsWith("#")) {
      // A URI line: finalize the pending segment.
      const uri = resolveUrl(line, playlistUrl);

      if (pendingByteRange) {
        lastByteRangeEnd = (pendingByteRange.offset ?? lastByteRangeEnd) + pendingByteRange.length;
      }

      segments.push({
        uri,
        duration: pendingDuration ?? 0,
        sequenceNumber,
        byteRange: pendingByteRange ?? undefined,
        key: currentKey,
        discontinuity: pendingDiscontinuity,
        mapUri: currentMapUri,
      });

      sequenceNumber++;
      pendingDuration = null;
      pendingByteRange = null;
      pendingDiscontinuity = false;
      firstSegment = false;
    }
    // All other tags (#EXT-X-VERSION, #EXT-X-PLAYLIST-TYPE, #EXT-X-MEDIA,
    // #EXT-X-PROGRAM-DATE-TIME, etc.) are intentionally ignored — see module
    // docstring.
  }

  void firstSegment; // reserved for future use (e.g. warning on missing #EXTINF); not currently branched on

  return {
    type: "media",
    targetDuration,
    segments,
    isLive,
    mediaSequenceStart,
  };
}

// ---------------------------------------------------------------------------
// Tag sub-parsers
// ---------------------------------------------------------------------------

function parseKeyTag(line: string, playlistUrl: string): KeyInfo {
  const attrs = parseAttributeList(line.substring(line.indexOf(":") + 1));
  const method = (stripQuotes(attrs.get("METHOD")) ?? "NONE") as KeyInfo["method"];
  const uriRaw = stripQuotes(attrs.get("URI"));
  const iv = stripQuotes(attrs.get("IV"));

  return {
    method,
    uri: uriRaw ? resolveUrl(uriRaw, playlistUrl) : undefined,
    iv,
  };
}

function parseByteRange(line: string, lastEnd: number): ByteRange {
  const rest = line.substring(line.indexOf(":") + 1);
  const [lengthStr, offsetStr] = rest.split("@");
  const length = Number(lengthStr);
  const offset = offsetStr !== undefined ? Number(offsetStr) : lastEnd;
  return { length, offset };
}

/**
 * Parse an HLS attribute-list (comma-separated KEY=VALUE, values may be
 * quoted strings containing commas) into a Map. This is intentionally a
 * small state machine rather than a naive split(",") because quoted
 * attribute values (e.g. CODECS="avc1.4d401f,mp4a.40.2") legitimately
 * contain commas.
 */
function parseAttributeList(input: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  const n = input.length;

  while (i < n) {
    // Skip leading commas/whitespace
    while (i < n && (input[i] === "," || input[i] === " ")) i++;
    if (i >= n) break;

    const eqIndex = input.indexOf("=", i);
    if (eqIndex === -1) break;

    const key = input.substring(i, eqIndex).trim();
    i = eqIndex + 1;

    let value: string;
    if (input[i] === '"') {
      const end = input.indexOf('"', i + 1);
      if (end === -1) {
        value = input.substring(i + 1);
        i = n;
      } else {
        value = input.substring(i, end + 1); // keep quotes; stripQuotes() removes them later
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

function stripQuotes(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.substring(1, value.length - 1);
  }
  return value;
}

/**
 * Resolve a URI found in a playlist against the playlist's own URL.
 * Handles absolute URLs, protocol-relative URLs, relative paths with "..",
 * and query-string-only references (e.g. "?variant=720p" against a
 * playlist served at a path with no trailing segment).
 */
export function resolveUrl(uri: string, baseUrl: string): string {
  return new URL(uri, baseUrl).toString();
}

// ---------------------------------------------------------------------------
// Codec support gating (spec §8: skip/error on HEVC/AV1/Opus/etc.)
// ---------------------------------------------------------------------------

import { SUPPORTED_CODEC_PREFIXES } from "../types";

/**
 * Returns true if every codec token in a CODECS attribute string is one we
 * can remux (stream-copy) without re-encoding. An empty/undefined CODECS
 * string is treated as "unknown" and passed through optimistically, since
 * many real-world playlists omit it — the mux step will surface a clear
 * error if it turns out to be unsupported.
 */
export function isSupportedCodecString(codecs: string | undefined): boolean {
  if (!codecs) return true;
  const tokens = codecs.split(",").map((t) => t.trim().toLowerCase());
  return tokens.every((token) =>
    SUPPORTED_CODEC_PREFIXES.some((prefix) => token.startsWith(prefix)),
  );
}

/** Pick the highest-bandwidth variant whose codecs (if declared) we support. */
export function selectHighestBandwidthVariant(
  master: MasterPlaylist,
): VariantStream | undefined {
  const supported = master.variants.filter((v) => isSupportedCodecString(v.codecs));
  if (supported.length === 0) return undefined;
  return supported.reduce((best, v) => (v.bandwidth > best.bandwidth ? v : best));
}
