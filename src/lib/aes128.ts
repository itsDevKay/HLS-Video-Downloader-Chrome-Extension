/**
 * AES-128 (CBC) HLS segment decryption via the Web Crypto API.
 *
 * Per RFC 8216 §5.2:
 *  - Segments encrypted with #EXT-X-KEY METHOD=AES-128 use AES-128 in CBC
 *    mode with PKCS#7 padding.
 *  - The IV is the `IV` attribute on #EXT-X-KEY if present (a 128-bit hex
 *    value, optionally 0x-prefixed). If absent, the IV is the segment's
 *    Media Sequence Number, encoded as a 16-byte big-endian integer.
 *  - The key itself is fetched once from the `URI` attribute (raw 16-byte
 *    binary, not base64/hex-encoded) and can be reused for every segment
 *    that references the same key URI.
 */

import type { KeyInfo } from "../types";

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecryptionError";
  }
}

/** Simple in-memory cache so a key URI is only fetched once per job. */
export class KeyCache {
  private cache = new Map<string, Promise<ArrayBuffer>>();

  async getKeyBytes(uri: string): Promise<ArrayBuffer> {
    let pending = this.cache.get(uri);
    if (!pending) {
      pending = fetchKeyBytes(uri);
      this.cache.set(uri, pending);
    }
    try {
      return await pending;
    } catch (err) {
      // Don't poison the cache on failure — allow a retry on the next call.
      this.cache.delete(uri);
      throw err;
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

async function fetchKeyBytes(uri: string): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(uri);
  } catch (err) {
    throw new DecryptionError(
      `Couldn't fetch decryption key: network error (${(err as Error).message})`,
    );
  }
  if (!res.ok) {
    throw new DecryptionError(`Couldn't fetch decryption key: HTTP ${res.status}`);
  }
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength !== 16) {
    throw new DecryptionError(
      `Decryption key has unexpected length ${bytes.byteLength} (expected 16 bytes)`,
    );
  }
  return bytes;
}

/**
 * Derive the 16-byte IV for a segment: the explicit #EXT-X-KEY IV attribute
 * if present, otherwise the segment's media sequence number as a 16-byte
 * big-endian integer (RFC 8216 §5.2).
 */
export function deriveIv(keyInfo: KeyInfo, sequenceNumber: number): Uint8Array {
  if (keyInfo.iv) {
    const hex = keyInfo.iv.startsWith("0x") || keyInfo.iv.startsWith("0X")
      ? keyInfo.iv.slice(2)
      : keyInfo.iv;
    if (hex.length !== 32) {
      throw new DecryptionError(`Malformed #EXT-X-KEY IV attribute: "${keyInfo.iv}"`);
    }
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  // Fallback: sequence number as a 16-byte big-endian integer.
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  // sequenceNumber fits comfortably in the low 32 bits for any realistic
  // playlist; write it into the last 4 bytes, leaving the rest zero.
  view.setUint32(12, sequenceNumber >>> 0, false);
  return iv;
}

/**
 * Decrypt one AES-128-CBC segment. `keyInfo.method` must be "AES-128" (the
 * caller is responsible for passing unencrypted segments through untouched
 * when method is "NONE").
 */
export async function decryptSegment(
  segmentBytes: ArrayBuffer,
  keyInfo: KeyInfo,
  sequenceNumber: number,
  keyCache: KeyCache,
): Promise<ArrayBuffer> {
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
    ["decrypt"],
  );

  try {
    return await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: iv as BufferSource },
      cryptoKey,
      segmentBytes,
    );
  } catch (err) {
    throw new DecryptionError(
      `Failed to decrypt segment #${sequenceNumber}: ${(err as Error).message}`,
    );
  }
}
