const CROCKFORD_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const CROCKFORD_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
  const ch = CROCKFORD_ALPHABET.charCodeAt(i);
  CROCKFORD_DECODE[ch] = i;
  const upper = CROCKFORD_ALPHABET[i]!.toUpperCase().charCodeAt(0);
  CROCKFORD_DECODE[upper] = i;
}

/**
 * Generate a 16-byte RFC 9562 UUIDv7.
 */
export function generateUuidV7Bytes(nowMs = Date.now()): Uint8Array {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // RFC 9562 variant (10xx)
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  return bytes;
}

/**
 * Encode 16 bytes (128 bits) as a 26-character lowercase Crockford base32 string
 * (2 leading zero bits + 128 data bits = 130 bits = 26 * 5-bit symbols).
 */
export function encodeCrockfordBase32(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new Error(`Expected 16 bytes for UUID encoding, got ${bytes.length}`);
  }
  const chars = new Array<string>(26);
  let bitPos = -2; // 2 leading zero bits so total width is 130 bits
  for (let i = 0; i < 26; i++) {
    let val = 0;
    for (let b = 0; b < 5; b++) {
      val <<= 1;
      const p = bitPos + b;
      if (p >= 0) {
        const byteIdx = p >> 3;
        const bitOffset = 7 - (p & 7);
        val |= (bytes[byteIdx]! >> bitOffset) & 1;
      }
    }
    chars[i] = CROCKFORD_ALPHABET[val]!;
    bitPos += 5;
  }
  return chars.join("");
}

/**
 * Decode a 26-character Crockford base32 string back into 16 bytes, or null if invalid.
 */
export function decodeCrockfordBase32(input: string): Uint8Array | null {
  if (input.length !== 26) return null;

  const symbols = new Uint8Array(26);
  for (let i = 0; i < 26; i++) {
    const code = input.charCodeAt(i);
    if (code >= 128) return null;
    const val = CROCKFORD_DECODE[code]!;
    if (val < 0) return null;
    symbols[i] = val;
  }

  // First symbol encodes 2 leading zero bits + top 3 bits of byte 0 (must be 0..7)
  if (symbols[0]! > 7) return null;

  const out = new Uint8Array(16);
  let bitPos = -2;
  for (let i = 0; i < 26; i++) {
    const val = symbols[i]!;
    for (let b = 0; b < 5; b++) {
      const p = bitPos + b;
      if (p >= 0) {
        const bit = (val >> (4 - b)) & 1;
        if (bit) {
          out[p >> 3]! |= 1 << (7 - (p & 7));
        }
      }
    }
    bitPos += 5;
  }
  return out;
}

/**
 * Generate a URL-safe, lexicographically sortable 26-char base32 UUIDv7 share ID.
 */
export function generateTabShareId(nowMs?: number): string {
  return encodeCrockfordBase32(generateUuidV7Bytes(nowMs));
}

export function normalizeTabShareId(input: string): string | null {
  const bytes = decodeCrockfordBase32(input);
  if (!bytes) return null;
  if ((bytes[6]! >> 4) !== 7) return null;
  if ((bytes[8]! & 0xc0) !== 0x80) return null;
  return encodeCrockfordBase32(bytes);
}

export function isValidTabShareId(input: string): boolean {
  return normalizeTabShareId(input) !== null;
}
