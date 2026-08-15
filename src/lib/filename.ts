/**
 * Filename templating (settings.filenameTemplate, default
 * "{tabTitle}-{timestamp}.mp4") and filesystem-safe sanitization.
 */

export interface FilenameTemplateVars {
  tabTitle: string;
  timestamp: number; // epoch ms
  sourceUrl: string;
}

/** Characters illegal (or awkward) across Windows/macOS/Linux filesystems. */
// eslint-disable-next-line no-control-regex
const ILLEGAL_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILENAME_LENGTH = 200; // leave headroom for the extension + OS limits

export function sanitizeFilenameComponent(input: string): string {
  let cleaned = input
    .replace(ILLEGAL_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length === 0) cleaned = "download";
  if (RESERVED_WINDOWS_NAMES.test(cleaned)) cleaned = `_${cleaned}`;

  // Strip trailing dots/spaces, which Windows silently drops (and which can
  // otherwise be used to spoof a different extension).
  cleaned = cleaned.replace(/[. ]+$/g, "");
  if (cleaned.length === 0) cleaned = "download";

  return cleaned;
}

function isoTimestamp(epochMs: number): string {
  // Filesystem-safe ISO-ish stamp: 2026-07-17T14-32-05
  return new Date(epochMs).toISOString().replace(/:/g, "-").replace(/\..+$/, "");
}

/**
 * Render `settings.filenameTemplate` against the given vars and return a
 * sanitized, extension-guaranteed filename. Supported placeholders:
 *   {tabTitle}   - source tab's title at capture time
 *   {timestamp}  - filesystem-safe ISO timestamp
 *   {hostname}   - hostname of the source playlist URL
 */
export function renderFilename(template: string, vars: FilenameTemplateVars): string {
  let hostname = "stream";
  try {
    hostname = new URL(vars.sourceUrl).hostname;
  } catch {
    // leave default
  }

  let rendered = template
    .replaceAll("{tabTitle}", vars.tabTitle || "video")
    .replaceAll("{timestamp}", isoTimestamp(vars.timestamp))
    .replaceAll("{hostname}", hostname);

  if (!rendered.trim()) {
    rendered = `video-${isoTimestamp(vars.timestamp)}.mp4`;
  }

  // Sanitize the whole rendered string but preserve a single trailing
  // ".mp4" if present (sanitizing the dot-containing extension separately
  // would otherwise mangle it via the illegal-char pass, though "." itself
  // is legal — this just guards against unrelated dots being introduced by
  // tabTitle content).
  const hasMp4Ext = /\.mp4$/i.test(rendered);
  const base = hasMp4Ext ? rendered.slice(0, -4) : rendered;
  const sanitizedBase = sanitizeFilenameComponent(base).slice(
    0,
    MAX_FILENAME_LENGTH - 4,
  );

  return `${sanitizedBase}.mp4`;
}

/**
 * Sanitizes a user-typed rename as literal text — unlike renderFilename,
 * this does NOT run {tabTitle}/{timestamp}/{hostname} placeholder
 * substitution, since a user typing "{" or "}" in a name has no reason to
 * expect template syntax and silently mangling their text would be worse
 * than leaving it as-is.
 */
export function sanitizeUserFilename(input: string): string {
  let base = input.trim();
  if (/\.mp4$/i.test(base)) base = base.slice(0, -4);

  const sanitizedBase = sanitizeFilenameComponent(base).slice(0, MAX_FILENAME_LENGTH - 4);
  return `${sanitizedBase}.mp4`;
}
