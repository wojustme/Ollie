// Pure TypeScript ISO/IEC 18004 QR Code decoder (Versions 1..14, ECC L/M/Q/H, Byte/Alphanumeric/Numeric)
// plus BarcodeDetector & file-image wrappers for Android/browser fallback when native iOS AVFoundation is unavailable.

const OLLIE_PAIR_PREFIX = "ollie://pair?";

/**
 * Validates whether a string is an Ollie LAN pairing URI (`ollie://pair?...#s=...`).
 * Mirrors `crates/ollie-control-protocol/src/identity.rs`.
 */
export function isOlliePairingUri(raw: string): boolean {
  return extractOlliePairingUri(raw) !== null;
}

/**
 * Extracts and validates an `ollie://pair?...#s=...` URI from scanned or pasted text
 * while preserving exact Base64 case in `pk`, `id`, and `#s=` tokens.
 */
export function extractOlliePairingUri(raw: string): string | null {
  const match = raw.match(/ollie:\/\/pair\/?\?[^\s"'<>]+/i);
  if (!match) return null;
  const qIdx = match[0].indexOf("?");
  if (qIdx < 0) return null;
  const candidate = OLLIE_PAIR_PREFIX + match[0].slice(qIdx + 1);
  const hashIdx = candidate.indexOf("#");
  if (hashIdx < 0) return null;
  const query = candidate.slice(OLLIE_PAIR_PREFIX.length, hashIdx);
  const fragment = candidate.slice(hashIdx + 1);

  let hasId = false;
  let hasPk = false;
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (key === "id" && val.length > 0) hasId = true;
    if (key === "pk" && val.length >= 32) hasPk = true;
  }

  let secret = "";
  for (const part of fragment.split("&")) {
    if (part.startsWith("s=")) {
      secret = part.slice(2);
      break;
    }
  }

  if (!hasId || !hasPk || secret.length < 16) return null;
  return candidate;
}

// ============================================================================
// Browser BarcodeDetector support (Android Chromium WebView / Chrome / Edge)
// ============================================================================

interface DetectedBarcode {
  rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect(source: ImageBitmapSource): Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<string[]>;
}

function getBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === "function" ? ctor : null;
}

let cachedDetectorPromise: Promise<BarcodeDetectorInstance | null> | null = null;

async function getQrBarcodeDetector(): Promise<BarcodeDetectorInstance | null> {
  if (cachedDetectorPromise) return cachedDetectorPromise;
  cachedDetectorPromise = (async () => {
    const Ctor = getBarcodeDetectorCtor();
    if (!Ctor) return null;
    try {
      if (typeof Ctor.getSupportedFormats === "function") {
        const formats = await Ctor.getSupportedFormats();
        if (!formats.includes("qr_code")) return null;
      }
      return new Ctor({ formats: ["qr_code"] });
    } catch {
      return null;
    }
  })();
  return cachedDetectorPromise;
}

export async function hasNativeBarcodeDetector(): Promise<boolean> {
  return (await getQrBarcodeDetector()) !== null;
}

export async function decodeQrWithBarcodeDetector(
  source: ImageBitmapSource
): Promise<string | null> {
  const detector = await getQrBarcodeDetector();
  if (!detector) return null;
  try {
    const results = await detector.detect(source);
    let fallback: string | null = null;
    for (const item of results) {
      const val = item.rawValue?.trim();
      if (!val) continue;
      if (extractOlliePairingUri(val)) return val;
      if (!fallback) fallback = val;
    }
    return fallback;
  } catch {
    return null;
  }
}

// ============================================================================
// Pure TypeScript ISO/IEC 18004 QR Decoder (Versions 1..14, ECC L/M/Q/H)
// ============================================================================

type EccLevelIndex = 0 | 1 | 2 | 3; // 0=L, 1=M, 2=Q, 3=H

interface EccBlockSpec {
  ecPerBlock: number;
  blocks: Array<[count: number, dataCodewords: number]>;
}

interface VersionDecodeSpec {
  version: number;
  alignments: number[];
  // Indexed by EccLevelIndex: [L, M, Q, H]
  ecc: [EccBlockSpec, EccBlockSpec, EccBlockSpec, EccBlockSpec];
}

const VERSION_SPECS: VersionDecodeSpec[] = [
  {
    version: 1,
    alignments: [],
    ecc: [
      { ecPerBlock: 7, blocks: [[1, 19]] },
      { ecPerBlock: 10, blocks: [[1, 16]] },
      { ecPerBlock: 13, blocks: [[1, 13]] },
      { ecPerBlock: 17, blocks: [[1, 9]] },
    ],
  },
  {
    version: 2,
    alignments: [6, 18],
    ecc: [
      { ecPerBlock: 10, blocks: [[1, 34]] },
      { ecPerBlock: 16, blocks: [[1, 28]] },
      { ecPerBlock: 22, blocks: [[1, 22]] },
      { ecPerBlock: 28, blocks: [[1, 16]] },
    ],
  },
  {
    version: 3,
    alignments: [6, 22],
    ecc: [
      { ecPerBlock: 15, blocks: [[1, 55]] },
      { ecPerBlock: 26, blocks: [[1, 44]] },
      { ecPerBlock: 18, blocks: [[2, 17]] },
      { ecPerBlock: 22, blocks: [[2, 13]] },
    ],
  },
  {
    version: 4,
    alignments: [6, 26],
    ecc: [
      { ecPerBlock: 20, blocks: [[1, 80]] },
      { ecPerBlock: 18, blocks: [[2, 32]] },
      { ecPerBlock: 26, blocks: [[2, 24]] },
      { ecPerBlock: 16, blocks: [[4, 9]] },
    ],
  },
  {
    version: 5,
    alignments: [6, 30],
    ecc: [
      { ecPerBlock: 26, blocks: [[1, 108]] },
      { ecPerBlock: 24, blocks: [[2, 43]] },
      { ecPerBlock: 18, blocks: [[2, 15], [2, 16]] },
      { ecPerBlock: 22, blocks: [[2, 11], [2, 12]] },
    ],
  },
  {
    version: 6,
    alignments: [6, 34],
    ecc: [
      { ecPerBlock: 18, blocks: [[2, 68]] },
      { ecPerBlock: 16, blocks: [[4, 27]] },
      { ecPerBlock: 24, blocks: [[4, 19]] },
      { ecPerBlock: 28, blocks: [[4, 15]] },
    ],
  },
  {
    version: 7,
    alignments: [6, 22, 38],
    ecc: [
      { ecPerBlock: 20, blocks: [[2, 78]] },
      { ecPerBlock: 18, blocks: [[4, 31]] },
      { ecPerBlock: 18, blocks: [[2, 14], [4, 15]] },
      { ecPerBlock: 26, blocks: [[4, 13], [1, 14]] },
    ],
  },
  {
    version: 8,
    alignments: [6, 24, 42],
    ecc: [
      { ecPerBlock: 24, blocks: [[2, 97]] },
      { ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },
      { ecPerBlock: 22, blocks: [[4, 18], [2, 19]] },
      { ecPerBlock: 26, blocks: [[4, 14], [2, 15]] },
    ],
  },
  {
    version: 9,
    alignments: [6, 26, 46],
    ecc: [
      { ecPerBlock: 30, blocks: [[2, 116]] },
      { ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },
      { ecPerBlock: 20, blocks: [[4, 16], [4, 17]] },
      { ecPerBlock: 24, blocks: [[4, 12], [4, 13]] },
    ],
  },
  {
    version: 10,
    alignments: [6, 28, 50],
    ecc: [
      { ecPerBlock: 18, blocks: [[2, 68], [2, 69]] },
      { ecPerBlock: 26, blocks: [[4, 43], [1, 44]] },
      { ecPerBlock: 24, blocks: [[6, 19], [2, 20]] },
      { ecPerBlock: 28, blocks: [[6, 15], [2, 16]] },
    ],
  },
  {
    version: 11,
    alignments: [6, 30, 54],
    ecc: [
      { ecPerBlock: 20, blocks: [[4, 81]] },
      { ecPerBlock: 30, blocks: [[1, 50], [4, 51]] },
      { ecPerBlock: 28, blocks: [[4, 22], [4, 23]] },
      { ecPerBlock: 24, blocks: [[3, 12], [8, 13]] },
    ],
  },
  {
    version: 12,
    alignments: [6, 32, 58],
    ecc: [
      { ecPerBlock: 24, blocks: [[2, 92], [2, 93]] },
      { ecPerBlock: 22, blocks: [[6, 36], [2, 37]] },
      { ecPerBlock: 26, blocks: [[4, 20], [6, 21]] },
      { ecPerBlock: 28, blocks: [[7, 14], [4, 15]] },
    ],
  },
  {
    version: 13,
    alignments: [6, 34, 62],
    ecc: [
      { ecPerBlock: 26, blocks: [[4, 107]] },
      { ecPerBlock: 22, blocks: [[8, 37], [1, 38]] },
      { ecPerBlock: 24, blocks: [[8, 20], [4, 21]] },
      { ecPerBlock: 22, blocks: [[12, 11], [4, 12]] },
    ],
  },
  {
    version: 14,
    alignments: [6, 26, 46, 66],
    ecc: [
      { ecPerBlock: 30, blocks: [[3, 115], [1, 116]] },
      { ecPerBlock: 24, blocks: [[4, 40], [5, 41]] },
      { ecPerBlock: 20, blocks: [[11, 16], [5, 17]] },
      { ecPerBlock: 24, blocks: [[11, 12], [5, 13]] },
    ],
  },
];

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function gfInv(a: number): number {
  if (a === 0) throw new Error("GF(256) division by zero");
  return GF_EXP[255 - GF_LOG[a]!]!;
}

function popcount(n: number): number {
  let v = n >>> 0;
  let c = 0;
  while (v !== 0) {
    v &= v - 1;
    c++;
  }
  return c;
}

// Precompute all 32 valid 15-bit format codewords
const FORMAT_LOOKUP: Array<{ codeword: number; eccIndex: EccLevelIndex; mask: number }> = [];
(() => {
  const eccBitsToIdx: Record<number, EccLevelIndex> = {
    0b01: 0, // L
    0b00: 1, // M
    0b11: 2, // Q
    0b10: 3, // H
  };
  for (let eccBits = 0; eccBits < 4; eccBits++) {
    for (let mask = 0; mask < 8; mask++) {
      const data = (eccBits << 3) | mask;
      let rem = data << 10;
      for (let i = 14; i >= 10; i--) {
        if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
      }
      const codeword = ((data << 10) | rem) ^ 0x5412;
      FORMAT_LOOKUP.push({ codeword, eccIndex: eccBitsToIdx[eccBits]!, mask });
    }
  }
})();

// Precompute BCH(18, 6) version codewords for versions 7..14
const VERSION_LOOKUP: Array<{ version: number; codeword: number }> = [];
(() => {
  for (let v = 7; v <= 14; v++) {
    let rem = v << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
    }
    VERSION_LOOKUP.push({ version: v, codeword: (v << 12) | rem });
  }
})();

function decodeFormatInfo(bitsA: number, bitsB: number): { eccIndex: EccLevelIndex; mask: number } | null {
  let bestDist = 4;
  let best: { eccIndex: EccLevelIndex; mask: number } | null = null;
  for (const entry of FORMAT_LOOKUP) {
    const d1 = popcount(bitsA ^ entry.codeword);
    const d2 = popcount(bitsB ^ entry.codeword);
    const d = Math.min(d1, d2);
    if (d < bestDist) {
      bestDist = d;
      best = { eccIndex: entry.eccIndex, mask: entry.mask };
      if (d === 0) break;
    }
  }
  return best;
}

function decodeVersionInfo(bitsA: number, bitsB: number): number | null {
  let bestDist = 4;
  let bestVersion: number | null = null;
  for (const entry of VERSION_LOOKUP) {
    const d = Math.min(popcount(bitsA ^ entry.codeword), popcount(bitsB ^ entry.codeword));
    if (d < bestDist) {
      bestDist = d;
      bestVersion = entry.version;
      if (d === 0) break;
    }
  }
  return bestVersion;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

// ============================================================================
// Reed-Solomon Error Correction (Euclidean + Chien + Forney over GF(256))
// ============================================================================

function polyTrim(p: number[]): number[] {
  let end = p.length;
  while (end > 1 && p[end - 1] === 0) end--;
  return p.slice(0, end);
}

function polyAdd(a: number[], b: number[]): number[] {
  const len = Math.max(a.length, b.length);
  const out = new Array<number>(len).fill(0);
  for (let i = 0; i < len; i++) {
    out[i] = (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return polyTrim(out);
}

function polyMul(a: number[], b: number[]): number[] {
  const out = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    if (ai === 0) continue;
    for (let j = 0; j < b.length; j++) {
      out[i + j] = out[i + j]! ^ gfMul(ai, b[j]!);
    }
  }
  return polyTrim(out);
}

function polyEval(p: number[], x: number): number {
  let acc = 0;
  for (let i = p.length - 1; i >= 0; i--) {
    acc = gfMul(acc, x) ^ p[i]!;
  }
  return acc;
}

/**
 * Corrects up to `floor(ecCount / 2)` byte errors in-place in `codewords` (MSB-first).
 * Returns true if the block is error-free or successfully corrected.
 */
export function reedSolomonCorrect(codewords: Uint8Array, ecCount: number): boolean {
  const n = codewords.length;
  const syndromes = new Array<number>(ecCount).fill(0);
  let hasError = false;
  for (let i = 0; i < ecCount; i++) {
    const alpha = GF_EXP[i]!;
    let s = 0;
    for (let k = 0; k < n; k++) {
      s = gfMul(s, alpha) ^ codewords[k]!;
    }
    syndromes[i] = s;
    if (s !== 0) hasError = true;
  }
  if (!hasError) return true;

  // Extended Euclidean algorithm on x^ecCount and S(x)
  let rLast = new Array<number>(ecCount + 1).fill(0);
  rLast[ecCount] = 1;
  let r = polyTrim(syndromes);
  let tLast = [0];
  let t = [1];

  const halfEc = ecCount >> 1;
  while (r.length - 1 >= halfEc) {
    if (r.length === 1 && r[0] === 0) return false;
    const rLeadInv = gfInv(r[r.length - 1]!);
    const q = new Array<number>(Math.max(1, rLast.length - r.length + 1)).fill(0);
    let rem = rLast.slice();
    while (rem.length >= r.length && !(rem.length === 1 && rem[0] === 0)) {
      const degDiff = rem.length - r.length;
      const scale = gfMul(rem[rem.length - 1]!, rLeadInv);
      q[degDiff] = q[degDiff]! ^ scale;
      for (let i = 0; i < r.length; i++) {
        rem[degDiff + i] = rem[degDiff + i]! ^ gfMul(r[i]!, scale);
      }
      rem = polyTrim(rem);
    }
    const nextT = polyAdd(tLast, polyMul(q, t));
    rLast = r;
    r = rem;
    tLast = t;
    t = nextT;
  }

  const sigmaZero = t[0] ?? 0;
  if (sigmaZero === 0) return false;
  const invZero = gfInv(sigmaZero);
  const sigma = t.map((c) => gfMul(c, invZero));
  const omega = r.map((c) => gfMul(c, invZero));
  const numErrors = sigma.length - 1;
  if (numErrors === 0 || numErrors > halfEc) return false;

  // Formal derivative of sigma(x) in GF(2^8): odd-degree terms shifted down
  const sigmaDeriv: number[] = [];
  for (let i = 1; i < sigma.length; i += 2) {
    sigmaDeriv[i - 1] = sigma[i]!;
    if (i + 1 < sigma.length) sigmaDeriv[i] = 0;
  }
  const deriv = polyTrim(sigmaDeriv.length > 0 ? sigmaDeriv : [0]);

  // Chien search over valid codeword positions
  const errorPositions: Array<{ idx: number; xInv: number; x: number }> = [];
  for (let power = 0; power < n; power++) {
    const xInv = power === 0 ? 1 : GF_EXP[255 - power]!;
    if (polyEval(sigma, xInv) === 0) {
      errorPositions.push({ idx: n - 1 - power, xInv, x: GF_EXP[power]! });
    }
  }
  if (errorPositions.length !== numErrors) return false;

  // Forney error magnitudes (first consecutive root b = 0 -> e = X * omega(X^-1) / sigma'(X^-1))
  for (const { idx, xInv, x } of errorPositions) {
    const denom = polyEval(deriv, xInv);
    if (denom === 0) return false;
    const num = gfMul(x, polyEval(omega, xInv));
    codewords[idx] = codewords[idx]! ^ gfMul(num, gfInv(denom));
  }

  // Re-verify syndromes are all zero
  for (let i = 0; i < ecCount; i++) {
    const alpha = GF_EXP[i]!;
    let s = 0;
    for (let k = 0; k < n; k++) {
      s = gfMul(s, alpha) ^ codewords[k]!;
    }
    if (s !== 0) return false;
  }
  return true;
}

// ============================================================================
// Matrix Decoding (from sampled N x N dark/light modules)
// ============================================================================

function buildFunctionMask(version: number, size: number, alignments: number[]): Uint8Array {
  const isFunc = new Uint8Array(size * size);
  const mark = (r: number, c: number) => {
    if (r >= 0 && c >= 0 && r < size && c < size) isFunc[r * size + c] = 1;
  };
  const markFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) mark(top + dr, left + dc);
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    mark(6, i);
    mark(i, 6);
  }

  for (let i = 0; i < alignments.length; i++) {
    for (let j = 0; j < alignments.length; j++) {
      const overlapsFinder =
        (i === 0 && j === 0) ||
        (i === 0 && j === alignments.length - 1) ||
        (i === alignments.length - 1 && j === 0);
      if (overlapsFinder) continue;
      const cr = alignments[i]!;
      const cc = alignments[j]!;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(cr + dr, cc + dc);
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) {
    mark(8, size - 1 - i);
    mark(size - 1 - i, 8);
  }
  mark(size - 8, 8);

  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      mark(a, b);
      mark(b, a);
    }
  }
  return isFunc;
}

const ALPHANUMERIC_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

function decodeDataBitstream(bytes: Uint8Array, version: number): string | null {
  let bitPos = 0;
  const totalBits = bytes.length * 8;
  const readBits = (count: number): number | null => {
    if (bitPos + count > totalBits) return null;
    let val = 0;
    for (let i = 0; i < count; i++) {
      const b = bytes[bitPos >> 3]!;
      val = (val << 1) | ((b >> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return val;
  };

  const chunks: Uint8Array[] = [];
  const utf8Encoder = new TextEncoder();

  while (bitPos + 4 <= totalBits) {
    const mode = readBits(4);
    if (mode === null || mode === 0) break;

    if (mode === 0b0111) {
      // ECI mode: read assignment number and continue
      const first = readBits(8);
      if (first === null) return null;
      if ((first & 0x80) !== 0) {
        if ((first & 0xc0) === 0x80) {
          if (readBits(8) === null) return null;
        } else if ((first & 0xe0) === 0xc0) {
          if (readBits(16) === null) return null;
        }
      }
      continue;
    }

    if (mode === 0b0100) {
      // Byte mode
      const countBits = version <= 9 ? 8 : 16;
      const len = readBits(countBits);
      if (len === null || bitPos + len * 8 > totalBits) return null;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        const b = readBits(8);
        if (b === null) return null;
        out[i] = b;
      }
      chunks.push(out);
    } else if (mode === 0b0010) {
      // Alphanumeric mode
      const countBits = version <= 9 ? 9 : 11;
      const len = readBits(countBits);
      if (len === null) return null;
      let str = "";
      let remaining = len;
      while (remaining >= 2) {
        const pair = readBits(11);
        if (pair === null) return null;
        const c1 = ALPHANUMERIC_CHARS[Math.floor(pair / 45)];
        const c2 = ALPHANUMERIC_CHARS[pair % 45];
        if (!c1 || !c2) return null;
        str += c1 + c2;
        remaining -= 2;
      }
      if (remaining === 1) {
        const single = readBits(6);
        if (single === null) return null;
        const c1 = ALPHANUMERIC_CHARS[single];
        if (!c1) return null;
        str += c1;
      }
      chunks.push(utf8Encoder.encode(str));
    } else if (mode === 0b0001) {
      // Numeric mode
      const countBits = version <= 9 ? 10 : 12;
      const len = readBits(countBits);
      if (len === null) return null;
      let str = "";
      let remaining = len;
      while (remaining >= 3) {
        const triple = readBits(10);
        if (triple === null || triple >= 1000) return null;
        str += String(triple).padStart(3, "0");
        remaining -= 3;
      }
      if (remaining === 2) {
        const pair = readBits(7);
        if (pair === null || pair >= 100) return null;
        str += String(pair).padStart(2, "0");
      } else if (remaining === 1) {
        const single = readBits(4);
        if (single === null || single >= 10) return null;
        str += String(single);
      }
      chunks.push(utf8Encoder.encode(str));
    } else {
      return null;
    }
  }

  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Decodes a sampled square `size x size` QR module grid (`1` = dark, `0` = light).
 */
export function decodeQrMatrix(modules: Uint8Array, size: number): string | null {
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 14) return null;
  const spec = VERSION_SPECS[version - 1];
  if (!spec) return null;

  // Read format bits copy A (around top-left finder)
  const tlCoords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  let fmtA = 0;
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i]!;
    fmtA = (fmtA << 1) | (modules[r * size + c]! & 1);
  }

  // Read format bits copy B (bottom-left + top-right)
  let fmtB = 0;
  for (let i = 0; i < 7; i++) {
    fmtB = (fmtB << 1) | (modules[(size - 1 - i) * size + 8]! & 1);
  }
  for (let i = 0; i < 8; i++) {
    fmtB = (fmtB << 1) | (modules[8 * size + (size - 8 + i)]! & 1);
  }

  const fmt = decodeFormatInfo(fmtA, fmtB);
  if (!fmt) return null;

  const eccSpec = spec.ecc[fmt.eccIndex];
  const isFunc = buildFunctionMask(version, size, spec.alignments);

  // Extract unmasked codewords in zig-zag order
  let totalCodewords = 0;
  for (const [count, dataCw] of eccSpec.blocks) {
    totalCodewords += count * (dataCw + eccSpec.ecPerBlock);
  }
  const rawCodewords = new Uint8Array(totalCodewords);
  let cwIndex = 0;
  let currentByte = 0;
  let bitsRead = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        const idx = r * size + c;
        if (isFunc[idx]) continue;
        let bit = modules[idx]! & 1;
        if (maskBit(fmt.mask, r, c)) bit ^= 1;
        currentByte = (currentByte << 1) | bit;
        bitsRead++;
        if (bitsRead === 8) {
          if (cwIndex < totalCodewords) {
            rawCodewords[cwIndex++] = currentByte;
          }
          currentByte = 0;
          bitsRead = 0;
        }
      }
    }
    upward = !upward;
  }
  if (cwIndex !== totalCodewords) return null;

  // De-interleave blocks
  const blocks: Array<{ dataLen: number; buf: Uint8Array }> = [];
  for (const [count, dataLen] of eccSpec.blocks) {
    for (let i = 0; i < count; i++) {
      blocks.push({ dataLen, buf: new Uint8Array(dataLen + eccSpec.ecPerBlock) });
    }
  }

  let cursor = 0;
  const maxDataLen = Math.max(...blocks.map((b) => b.dataLen));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.dataLen) blk.buf[i] = rawCodewords[cursor++]!;
    }
  }
  for (let i = 0; i < eccSpec.ecPerBlock; i++) {
    for (const blk of blocks) {
      blk.buf[blk.dataLen + i] = rawCodewords[cursor++]!;
    }
  }

  // Reed-Solomon correct each block & concatenate data bytes
  let totalDataBytes = 0;
  for (const blk of blocks) {
    if (!reedSolomonCorrect(blk.buf, eccSpec.ecPerBlock)) return null;
    totalDataBytes += blk.dataLen;
  }

  const dataBytes = new Uint8Array(totalDataBytes);
  let outPos = 0;
  for (const blk of blocks) {
    dataBytes.set(blk.buf.subarray(0, blk.dataLen), outPos);
    outPos += blk.dataLen;
  }

  return decodeDataBitstream(dataBytes, version);
}

// ============================================================================
// Image Binarization, Finder Detection & Projective Sampling
// ============================================================================

interface FinderCandidate {
  x: number;
  y: number;
  moduleSize: number;
  count: number;
}

function binarizeAdaptive(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  invert: boolean
): Uint8Array {
  const blockSize = 8;
  const bxCount = Math.max(1, Math.ceil(width / blockSize));
  const byCount = Math.max(1, Math.ceil(height / blockSize));
  const blockMeans = new Uint8Array(bxCount * byCount);

  for (let by = 0; by < byCount; by++) {
    const y0 = by * blockSize;
    const y1 = Math.min(height, y0 + blockSize);
    for (let bx = 0; bx < bxCount; bx++) {
      const x0 = bx * blockSize;
      const x1 = Math.min(width, x0 + blockSize);
      let minV = 255;
      let maxV = 0;
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const v = gray[row + x]!;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
          sum += v;
          cnt++;
        }
      }
      let mean = cnt > 0 ? sum / cnt : 128;
      if (maxV - minV <= 24) {
        mean = minV * 0.5;
        if (by > 0 && bx > 0) {
          const avgNeighbor =
            (blockMeans[(by - 1) * bxCount + bx]! +
              2 * blockMeans[by * bxCount + (bx - 1)]! +
              blockMeans[(by - 1) * bxCount + (bx - 1)]!) *
            0.25;
          if (minV < avgNeighbor) mean = avgNeighbor;
        }
      }
      blockMeans[by * bxCount + bx] = Math.round(mean);
    }
  }

  const bin = new Uint8Array(width * height);
  for (let by = 0; by < byCount; by++) {
    const y0 = by * blockSize;
    const y1 = Math.min(height, y0 + blockSize);
    const ty0 = Math.max(0, by - 2);
    const ty1 = Math.min(byCount - 1, by + 2);
    for (let bx = 0; bx < bxCount; bx++) {
      const x0 = bx * blockSize;
      const x1 = Math.min(width, x0 + blockSize);
      const tx0 = Math.max(0, bx - 2);
      const tx1 = Math.min(bxCount - 1, bx + 2);
      let sum = 0;
      let cnt = 0;
      for (let ty = ty0; ty <= ty1; ty++) {
        const tRow = ty * bxCount;
        for (let tx = tx0; tx <= tx1; tx++) {
          sum += blockMeans[tRow + tx]!;
          cnt++;
        }
      }
      const threshold = sum / Math.max(1, cnt);
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const isDark = gray[row + x]! <= threshold;
          bin[row + x] = invert ? (isDark ? 0 : 1) : isDark ? 1 : 0;
        }
      }
    }
  }
  return bin;
}

function checkFinderRatio(counts: [number, number, number, number, number]): boolean {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  if (total < 7) return false;
  const mod = total / 7;
  const maxVar = mod * 0.55;
  return (
    Math.abs(mod - counts[0]) < maxVar &&
    Math.abs(mod - counts[1]) < maxVar &&
    Math.abs(3 * mod - counts[2]) < 3 * maxVar &&
    Math.abs(mod - counts[3]) < maxVar &&
    Math.abs(mod - counts[4]) < maxVar
  );
}

function crossCheckVertical(
  bin: Uint8Array,
  width: number,
  height: number,
  startY: number,
  centerX: number,
  maxCount: number,
  origTotal: number
): number | null {
  const x = Math.floor(centerX);
  if (x < 0 || x >= width) return null;
  const c: [number, number, number, number, number] = [0, 0, 0, 0, 0];

  let y = startY;
  while (y >= 0 && bin[y * width + x] === 1) {
    c[2]++;
    y--;
  }
  if (y < 0) return null;
  while (y >= 0 && bin[y * width + x] === 0 && c[1] <= maxCount) {
    c[1]++;
    y--;
  }
  if (y < 0 || c[1] > maxCount) return null;
  while (y >= 0 && bin[y * width + x] === 1 && c[0] <= maxCount) {
    c[0]++;
    y--;
  }
  if (c[0] > maxCount) return null;

  y = startY + 1;
  while (y < height && bin[y * width + x] === 1) {
    c[2]++;
    y++;
  }
  if (y >= height) return null;
  while (y < height && bin[y * width + x] === 0 && c[3] <= maxCount) {
    c[3]++;
    y++;
  }
  if (y >= height || c[3] > maxCount) return null;
  while (y < height && bin[y * width + x] === 1 && c[4] <= maxCount) {
    c[4]++;
    y++;
  }
  if (c[4] > maxCount) return null;

  const total = c[0] + c[1] + c[2] + c[3] + c[4];
  if (5 * Math.abs(total - origTotal) >= 2 * origTotal) return null;
  if (!checkFinderRatio(c)) return null;
  return y - c[4] - c[3] - c[2] * 0.5;
}

function crossCheckHorizontal(
  bin: Uint8Array,
  width: number,
  height: number,
  startX: number,
  centerY: number,
  maxCount: number,
  origTotal: number
): number | null {
  const y = Math.floor(centerY);
  if (y < 0 || y >= height) return null;
  const row = y * width;
  const c: [number, number, number, number, number] = [0, 0, 0, 0, 0];

  let x = startX;
  while (x >= 0 && bin[row + x] === 1) {
    c[2]++;
    x--;
  }
  if (x < 0) return null;
  while (x >= 0 && bin[row + x] === 0 && c[1] <= maxCount) {
    c[1]++;
    x--;
  }
  if (x < 0 || c[1] > maxCount) return null;
  while (x >= 0 && bin[row + x] === 1 && c[0] <= maxCount) {
    c[0]++;
    x--;
  }
  if (c[0] > maxCount) return null;

  x = startX + 1;
  while (x < width && bin[row + x] === 1) {
    c[2]++;
    x++;
  }
  if (x >= width) return null;
  while (x < width && bin[row + x] === 0 && c[3] <= maxCount) {
    c[3]++;
    x++;
  }
  if (x >= width || c[3] > maxCount) return null;
  while (x < width && bin[row + x] === 1 && c[4] <= maxCount) {
    c[4]++;
    x++;
  }
  if (c[4] > maxCount) return null;

  const total = c[0] + c[1] + c[2] + c[3] + c[4];
  if (5 * Math.abs(total - origTotal) >= origTotal) return null;
  if (!checkFinderRatio(c)) return null;
  return x - c[4] - c[3] - c[2] * 0.5;
}

function crossCheckDiagonal(
  bin: Uint8Array,
  width: number,
  height: number,
  centerY: number,
  centerX: number
): boolean {
  const cy = Math.floor(centerY);
  const cx = Math.floor(centerX);
  const c: [number, number, number, number, number] = [0, 0, 0, 0, 0];

  let i = 0;
  while (cy - i >= 0 && cx - i >= 0 && bin[(cy - i) * width + (cx - i)] === 1) {
    c[2]++;
    i++;
  }
  if (cy - i < 0 || cx - i < 0) return false;
  while (cy - i >= 0 && cx - i >= 0 && bin[(cy - i) * width + (cx - i)] === 0) {
    c[1]++;
    i++;
  }
  if (cy - i < 0 || cx - i < 0) return false;
  while (cy - i >= 0 && cx - i >= 0 && bin[(cy - i) * width + (cx - i)] === 1) {
    c[0]++;
    i++;
  }

  i = 1;
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 1) {
    c[2]++;
    i++;
  }
  if (cy + i >= height || cx + i >= width) return false;
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 0) {
    c[3]++;
    i++;
  }
  if (cy + i >= height || cx + i >= width) return false;
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 1) {
    c[4]++;
    i++;
  }

  return checkFinderRatio(c);
}

function findFinderPatterns(bin: Uint8Array, width: number, height: number): FinderCandidate[] {
  const candidates: FinderCandidate[] = [];
  const step = Math.max(1, Math.floor(Math.min(width, height) / 140));

  const tryRegister = (counts: [number, number, number, number, number], y: number, endX: number) => {
    const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
    const centerX0 = endX - counts[4] - counts[3] - counts[2] * 0.5;
    const centerY = crossCheckVertical(bin, width, height, y, centerX0, counts[2], total);
    if (centerY === null) return;
    const centerX = crossCheckHorizontal(
      bin,
      width,
      height,
      Math.floor(centerX0),
      centerY,
      counts[2],
      total
    );
    if (centerX === null) return;
    if (!crossCheckDiagonal(bin, width, height, centerY, centerX)) return;

    const moduleSize = total / 7;
    for (const existing of candidates) {
      const dist = Math.hypot(existing.x - centerX, existing.y - centerY);
      if (dist <= Math.max(existing.moduleSize, moduleSize) * 1.6) {
        const nextCount = existing.count + 1;
        existing.x = (existing.x * existing.count + centerX) / nextCount;
        existing.y = (existing.y * existing.count + centerY) / nextCount;
        existing.moduleSize = (existing.moduleSize * existing.count + moduleSize) / nextCount;
        existing.count = nextCount;
        return;
      }
    }
    candidates.push({ x: centerX, y: centerY, moduleSize, count: 1 });
  };

  for (let y = step; y < height; y += step) {
    const row = y * width;
    const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    let state = 0;

    for (let x = 0; x < width; x++) {
      if (bin[row + x] === 1) {
        if ((state & 1) === 1) state++;
        counts[state]!++;
      } else {
        if ((state & 1) === 0) {
          if (state === 4) {
            if (checkFinderRatio(counts)) {
              tryRegister(counts, y, x);
              state = 0;
              counts[0] = 0;
              counts[1] = 0;
              counts[2] = 0;
              counts[3] = 0;
              counts[4] = 0;
            } else {
              counts[0] = counts[2];
              counts[1] = counts[3];
              counts[2] = counts[4];
              counts[3] = 1;
              counts[4] = 0;
              state = 3;
            }
          } else {
            state++;
            counts[state]!++;
          }
        } else {
          counts[state]!++;
        }
      }
    }
    if (state === 4 && checkFinderRatio(counts)) {
      tryRegister(counts, y, width);
    }
  }

  candidates.sort((a, b) => b.count - a.count);
  return candidates;
}

interface OrderedFinders {
  tl: FinderCandidate;
  tr: FinderCandidate;
  bl: FinderCandidate;
}

function orderFinderTriplet(
  a: FinderCandidate,
  b: FinderCandidate,
  c: FinderCandidate
): OrderedFinders {
  const dab = Math.hypot(a.x - b.x, a.y - b.y);
  const dbc = Math.hypot(b.x - c.x, b.y - c.y);
  const dca = Math.hypot(c.x - a.x, c.y - a.y);

  let tl: FinderCandidate;
  let p1: FinderCandidate;
  let p2: FinderCandidate;
  if (dbc >= dab && dbc >= dca) {
    tl = a;
    p1 = b;
    p2 = c;
  } else if (dca >= dab && dca >= dbc) {
    tl = b;
    p1 = a;
    p2 = c;
  } else {
    tl = c;
    p1 = a;
    p2 = b;
  }

  // In image coords (+x right, +y down), cross(p1 - tl, p2 - tl) > 0 means p1 is TR and p2 is BL.
  const cross = (p1.x - tl.x) * (p2.y - tl.y) - (p1.y - tl.y) * (p2.x - tl.x);
  return cross >= 0 ? { tl, tr: p1, bl: p2 } : { tl, tr: p2, bl: p1 };
}

function findAlignmentPattern(
  bin: Uint8Array,
  width: number,
  height: number,
  estX: number,
  estY: number,
  moduleSize: number
): { x: number; y: number } | null {
  const radius = Math.max(6, Math.round(moduleSize * 6));
  const minX = Math.max(0, Math.floor(estX - radius));
  const maxX = Math.min(width - 1, Math.ceil(estX + radius));
  const minY = Math.max(0, Math.floor(estY - radius));
  const maxY = Math.min(height - 1, Math.ceil(estY + radius));

  let best: { x: number; y: number; dist: number } | null = null;
  const maxVar = moduleSize * 0.7;

  const check111 = (c0: number, c1: number, c2: number) =>
    Math.abs(c0 - moduleSize) < maxVar &&
    Math.abs(c1 - moduleSize) < maxVar &&
    Math.abs(c2 - moduleSize) < maxVar;

  for (let y = minY; y <= maxY; y++) {
    const row = y * width;
    let state = 0;
    const c: [number, number, number] = [0, 0, 0];
    for (let x = minX; x <= maxX; x++) {
      const dark = bin[row + x] === 1;
      if (state === 0) {
        if (!dark) {
          c[0]++;
        } else if (c[0] > 0) {
          state = 1;
          c[1] = 1;
        }
      } else if (state === 1) {
        if (dark) {
          c[1]++;
        } else {
          state = 2;
          c[2] = 1;
        }
      } else {
        if (!dark) {
          c[2]++;
        } else {
          if (check111(c[0], c[1], c[2])) {
            const cx = x - c[2] - c[1] * 0.5;
            // Verify vertical white-black-white centered on (cx, y)
            const ix = Math.floor(cx);
            let upB = 0;
            let downB = 0;
            let uy = y;
            while (uy >= minY && bin[uy * width + ix] === 1) {
              upB++;
              uy--;
            }
            let dy = y + 1;
            while (dy <= maxY && bin[dy * width + ix] === 1) {
              downB++;
              dy++;
            }
            const midB = upB + downB;
            if (Math.abs(midB - moduleSize) < maxVar) {
              let upW = 0;
              while (uy >= minY && bin[uy * width + ix] === 0 && upW < moduleSize * 2) {
                upW++;
                uy--;
              }
              let downW = 0;
              while (dy <= maxY && bin[dy * width + ix] === 0 && downW < moduleSize * 2) {
                downW++;
                dy++;
              }
              if (check111(upW, midB, downW)) {
                const cy = dy - downW - midB * 0.5;
                const dist = Math.hypot(cx - estX, cy - estY);
                if (!best || dist < best.dist) {
                  best = { x: cx, y: cy, dist };
                }
              }
            }
          }
          c[0] = c[2];
          c[1] = 1;
          c[2] = 0;
          state = 1;
        }
      }
    }
  }
  return best ? { x: best.x, y: best.y } : null;
}

// Solve 8x8 linear system A * h = b via Gaussian elimination with partial pivoting
function solveHomography(
  src: Array<[number, number]>,
  dst: Array<[number, number]>
): number[] | null {
  const mat: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = src[i]!;
    const [x, y] = dst[i]!;
    mat.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    mat.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }

  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(mat[col]![col]!);
    for (let r = col + 1; r < 8; r++) {
      const val = Math.abs(mat[r]![col]!);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = mat[col]!;
      mat[col] = mat[pivotRow]!;
      mat[pivotRow] = tmp;
    }
    const pivot = mat[col]![col]!;
    for (let j = col; j <= 8; j++) mat[col]![j] = mat[col]![j]! / pivot;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = mat[r]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= 8; j++) {
        mat[r]![j] = mat[r]![j]! - factor * mat[col]![j]!;
      }
    }
  }
  return [
    mat[0]![8]!, mat[1]![8]!, mat[2]![8]!,
    mat[3]![8]!, mat[4]![8]!, mat[5]![8]!,
    mat[6]![8]!, mat[7]![8]!, 1,
  ];
}

function sampleGrid(
  bin: Uint8Array,
  width: number,
  height: number,
  size: number,
  h: number[]
): Uint8Array | null {
  const modules = new Uint8Array(size * size);
  for (let r = 0; r < size; r++) {
    const v = r + 0.5;
    for (let c = 0; c < size; c++) {
      const u = c + 0.5;
      const denom = h[6]! * u + h[7]! * v + h[8]!;
      if (Math.abs(denom) < 1e-9) return null;
      const ix = Math.floor((h[0]! * u + h[1]! * v + h[2]!) / denom);
      const iy = Math.floor((h[3]! * u + h[4]! * v + h[5]!) / denom);
      if (ix < 0 || ix >= width || iy < 0 || iy >= height) return null;
      modules[r * size + c] = bin[iy * width + ix]!;
    }
  }
  return modules;
}

function tryDecodeFromOrderedFinders(
  bin: Uint8Array,
  width: number,
  height: number,
  ordered: OrderedFinders
): string | null {
  const { tl, tr, bl } = ordered;
  const avgMod = (tl.moduleSize + tr.moduleSize + bl.moduleSize) / 3;
  if (avgMod < 0.7) return null;

  const distTop = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const distLeft = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const ratio = Math.max(distTop, distLeft) / Math.max(1, Math.min(distTop, distLeft));
  if (ratio > 1.35) return null;

  const estDimRaw = Math.round((distTop + distLeft) / (2 * avgMod)) + 7;
  const estVersion = Math.max(1, Math.min(14, Math.round((estDimRaw - 17) / 4)));

  // Try estimated version first, then +/- 1 in case of slight perspective foreshortening.
  const versionsToTry = [estVersion];
  if (estVersion > 1) versionsToTry.push(estVersion - 1);
  if (estVersion < 14) versionsToTry.push(estVersion + 1);

  const triedVersions = new Set<number>();

  const attemptVersion = (version: number): string | null => {
    if (triedVersions.has(version) || version < 1 || version > 14) return null;
    triedVersions.add(version);
    const size = version * 4 + 17;

    const affineBrX = tr.x + bl.x - tl.x;
    const affineBrY = tr.y + bl.y - tl.y;

    const homographies: number[][] = [];

    if (version >= 2) {
      const brOffset = 3 / (size - 7);
      const estAlignX = affineBrX - brOffset * (tr.x - tl.x) - brOffset * (bl.x - tl.x);
      const estAlignY = affineBrY - brOffset * (tr.y - tl.y) - brOffset * (bl.y - tl.y);
      const align = findAlignmentPattern(bin, width, height, estAlignX, estAlignY, avgMod);
      if (align) {
        const hAlign = solveHomography(
          [
            [3.5, 3.5],
            [size - 3.5, 3.5],
            [3.5, size - 3.5],
            [size - 6.5, size - 6.5],
          ],
          [
            [tl.x, tl.y],
            [tr.x, tr.y],
            [bl.x, bl.y],
            [align.x, align.y],
          ]
        );
        if (hAlign) homographies.push(hAlign);
      }
    }

    // Pure affine fallback (exact for v1 and frontal/low-tilt captures)
    const hAffine = solveHomography(
      [
        [3.5, 3.5],
        [size - 3.5, 3.5],
        [3.5, size - 3.5],
        [size - 3.5, size - 3.5],
      ],
      [
        [tl.x, tl.y],
        [tr.x, tr.y],
        [bl.x, bl.y],
        [affineBrX, affineBrY],
      ]
    );
    if (hAffine) homographies.push(hAffine);

    for (const h of homographies) {
      const grid = sampleGrid(bin, width, height, size, h);
      if (!grid) continue;

      // For v >= 7, verify version bits and jump to exact version if needed
      if (version >= 7) {
        let vBitsA = 0;
        let vBitsB = 0;
        for (let i = 17; i >= 0; i--) {
          const a = Math.floor(i / 3);
          const b = size - 11 + (i % 3);
          vBitsA = (vBitsA << 1) | (grid[a * size + b]! & 1);
          vBitsB = (vBitsB << 1) | (grid[b * size + a]! & 1);
        }
        const verifiedV = decodeVersionInfo(vBitsA, vBitsB);
        if (verifiedV !== null && verifiedV !== version && !triedVersions.has(verifiedV)) {
          const retry = attemptVersion(verifiedV);
          if (retry !== null) return retry;
        }
      }

      const decoded = decodeQrMatrix(grid, size);
      if (decoded !== null) return decoded;
    }
    return null;
  };

  for (const v of versionsToTry) {
    const res = attemptVersion(v);
    if (res !== null) return res;
  }
  return null;
}

/**
 * Decodes a QR code from an 8-bit grayscale buffer (`width * height` luminance bytes).
 */
export function decodeQrFromGrayscale(
  gray: Uint8ClampedArray,
  width: number,
  height: number
): string | null {
  if (width < 21 || height < 21 || gray.length < width * height) return null;

  for (const invert of [false, true]) {
    const bin = binarizeAdaptive(gray, width, height, invert);
    const candidates = findFinderPatterns(bin, width, height);
    if (candidates.length < 3) continue;

    const top = candidates.slice(0, 6);
    for (let i = 0; i < top.length; i++) {
      for (let j = i + 1; j < top.length; j++) {
        for (let k = j + 1; k < top.length; k++) {
          const ordered = orderFinderTriplet(top[i]!, top[j]!, top[k]!);
          const res = tryDecodeFromOrderedFinders(bin, width, height, ordered);
          if (res !== null) return res;
        }
      }
    }
  }
  return null;
}

/**
 * Decodes a QR code from RGBA `ImageData` (e.g. from a `<canvas>` frame or uploaded photo).
 */
export function decodeQrFromImageData(imageData: {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}): string | null {
  const { data, width, height } = imageData;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (data[p]! * 77 + data[p + 1]! * 150 + data[p + 2]! * 29) >> 8;
  }
  return decodeQrFromGrayscale(gray, width, height);
}

/**
 * Decodes a QR code from an image `File` / `Blob` (photo capture or album upload)
 * using native `BarcodeDetector` first and falling back to our pure-TS decoder.
 */
export async function decodeQrFromImageFile(file: Blob): Promise<string | null> {
  let bitmap: ImageBitmap | null = null;
  let imgEl: HTMLImageElement | null = null;
  let objectUrl: string | null = null;

  try {
    let sourceWidth = 0;
    let sourceHeight = 0;
    let drawable: CanvasImageSource;

    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(file);
      const nativeHit = await decodeQrWithBarcodeDetector(bitmap);
      if (nativeHit) return nativeHit;
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
      drawable = bitmap;
    } else {
      objectUrl = URL.createObjectURL(file);
      imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Failed to decode image"));
        img.src = objectUrl!;
      });
      const nativeHit = await decodeQrWithBarcodeDetector(imgEl);
      if (nativeHit) return nativeHit;
      sourceWidth = imgEl.naturalWidth;
      sourceHeight = imgEl.naturalHeight;
      drawable = imgEl;
    }

    if (sourceWidth < 21 || sourceHeight < 21) return null;

    // Try up to 960px max edge first, then a center crop for photos taken at arm's length.
    const maxEdge = 960;
    const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(21, Math.round(sourceWidth * scale));
    canvas.height = Math.max(21, Math.round(sourceHeight * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height);

    const fullHit = decodeQrFromImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (fullHit) return fullHit;

    // Center 65% crop pass for small QR codes in high-res camera photos
    const cropW = Math.round(sourceWidth * 0.65);
    const cropH = Math.round(sourceHeight * 0.65);
    const cropX = Math.round((sourceWidth - cropW) * 0.5);
    const cropY = Math.round((sourceHeight - cropH) * 0.5);
    const cropScale = Math.min(1, 720 / Math.max(cropW, cropH));
    canvas.width = Math.max(21, Math.round(cropW * cropScale));
    canvas.height = Math.max(21, Math.round(cropH * cropScale));
    ctx.drawImage(drawable, cropX, cropY, cropW, cropH, 0, 0, canvas.width, canvas.height);
    return decodeQrFromImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
  } finally {
    bitmap?.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    void imgEl;
  }
}
