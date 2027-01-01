// Pure TypeScript ISO/IEC 18004 QR Code generator (Byte mode, ECC Level L, Versions 1..14).
// Zero external dependencies; encodes up to 458 UTF-8 bytes cleanly for ollie://pair?...#s=... URIs.

interface VersionSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: Array<[count: number, dataCodewords: number]>;
  alignments: number[];
}

// ISO/IEC 18004 Table 7 & Table 9 (Error Correction Level L, Versions 1..14)
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, blocks: [[1, 19]], alignments: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, blocks: [[1, 34]], alignments: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, blocks: [[1, 55]], alignments: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, blocks: [[1, 80]], alignments: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, blocks: [[1, 108]], alignments: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, blocks: [[2, 68]], alignments: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 20, blocks: [[2, 78]], alignments: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 24, blocks: [[2, 97]], alignments: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 30, blocks: [[2, 116]], alignments: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 18, blocks: [[2, 68], [2, 69]], alignments: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 20, blocks: [[4, 81]], alignments: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 24, blocks: [[2, 92], [2, 93]], alignments: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecPerBlock: 26, blocks: [[4, 107]], alignments: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecPerBlock: 30, blocks: [[3, 115], [1, 116]], alignments: [6, 26, 46, 66] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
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

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1]! ^ gfMul(gen[j + 1]!, factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount]!, factor);
  }
  return rem;
}

function computeFormatBits(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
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

export interface QrMatrix {
  version: number;
  size: number;
  /** Row-major 0/1 module values (`modules[r * size + c] === 1` means dark). */
  modules: Uint8Array;
}

export function encodeQrCode(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((v) => {
    const capacity = v.blocks.reduce((acc, [n, k]) => acc + n * k, 0);
    const countBits = v.version <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + bytes.length * 8;
    return Math.ceil(neededBits / 8) <= capacity;
  });
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 458)`);
  }

  const totalDataCw = spec.blocks.reduce((acc, [n, k]) => acc + n * k, 0);
  const countBits = spec.version <= 9 ? 8 : 16;

  // Build bit stream: Mode 0100 (Byte), length, bytes, terminator, pad bytes
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataCw * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(totalDataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!;
    dataCw[byteIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataCw) {
    dataCw[byteIdx++] = padBytes[padIdx++ & 1]!;
  }

  // Split into RS blocks & interleave data + EC codewords
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const [count, len] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const slice = dataCw.subarray(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
    }
  }

  const finalCodewords: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalCodewords.push(blk[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const blk of ecBlocks) {
      finalCodewords.push(blk[i]!);
    }
  }

  const size = spec.version * 4 + 17;
  const baseModules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    baseModules[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const onOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const onInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, onOuter || onInner);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const pos = spec.alignments;
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      const cr = pos[i]!;
      const cc = pos[j]!;
      const overlapsFinder =
        (i === 0 && j === 0) ||
        (i === 0 && j === pos.length - 1) ||
        (i === pos.length - 1 && j === 0);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (Versions >= 7)
  if (spec.version >= 7) {
    const vbits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward 2-column zig-zag
  const totalDataBits = finalCodewords.length * 8;
  let bitCursor = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r * size + c]) continue;
        let dark = false;
        if (bitCursor < totalDataBits) {
          const cw = finalCodewords[bitCursor >> 3]!;
          dark = ((cw >> (7 - (bitCursor & 7))) & 1) === 1;
          bitCursor++;
        }
        baseModules[r * size + c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c;
        if (!isFunc[idx] && maskBit(mask, r, c)) {
          candidate[idx] = (candidate[idx] ?? 0) ^ 1;
        }
      }
    }
    writeFormatInfo(candidate, size, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;

  return { version: spec.version, size, modules: bestModules };
}

function writeFormatInfo(mods: Uint8Array, size: number, mask: number) {
  const fmt = computeFormatBits(mask);
  const bit = (i: number) => (fmt >> i) & 1;

  // Around top-left finder
  const tlCoords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i]!;
    mods[r * size + c] = bit(14 - i);
  }

  // Split across bottom-left and top-right
  for (let i = 0; i < 7; i++) {
    mods[(size - 1 - i) * size + 8] = bit(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    mods[8 * size + (size - 8 + i)] = bit(7 - i);
  }
}

function evaluatePenalty(mods: Uint8Array, size: number): number {
  let penalty = 0;
  // Rule 1: runs of 5+ identical modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runVal = mods[r * size]!;
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const v = mods[r * size + c]!;
      if (v === runVal) runLen++;
      else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runVal = mods[c]!;
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const v = mods[r * size + c]!;
      if (v === runVal) runLen++;
      else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 uniform blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mods[r * size + c]!;
      if (
        v === mods[r * size + c + 1] &&
        v === mods[(r + 1) * size + c] &&
        v === mods[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }
  // Rule 3: 1:1:3:1:1 dark:light:dark:light:dark preceded or followed by 4 light modules
  const hasFinderLike = (get: (i: number) => number, i: number) => {
    const a =
      get(i) === 1 &&
      get(i + 1) === 0 &&
      get(i + 2) === 1 &&
      get(i + 3) === 1 &&
      get(i + 4) === 1 &&
      get(i + 5) === 0 &&
      get(i + 6) === 1 &&
      get(i + 7) === 0 &&
      get(i + 8) === 0 &&
      get(i + 9) === 0 &&
      get(i + 10) === 0;
    const b =
      get(i) === 0 &&
      get(i + 1) === 0 &&
      get(i + 2) === 0 &&
      get(i + 3) === 0 &&
      get(i + 4) === 1 &&
      get(i + 5) === 0 &&
      get(i + 6) === 1 &&
      get(i + 7) === 1 &&
      get(i + 8) === 1 &&
      get(i + 9) === 0 &&
      get(i + 10) === 1;
    return a || b;
  };
  for (let r = 0; r < size; r++) {
    const rowAt = (c: number) => mods[r * size + c]!;
    for (let c = 0; c <= size - 11; c++) {
      if (hasFinderLike(rowAt, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    const colAt = (r: number) => mods[r * size + c]!;
    for (let r = 0; r <= size - 11; r++) {
      if (hasFinderLike(colAt, r)) penalty += 40;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let i = 0; i < mods.length; i++) dark += mods[i]!;
  const k = Math.floor(Math.abs((dark * 100) / mods.length - 50) / 5);
  penalty += k * 10;
  return penalty;
}

/** Build a compact single-path SVG `d` attribute for crisp vector rendering at any DPI. */
export function qrMatrixToSvgPath(qr: QrMatrix): string {
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (qr.modules[r * qr.size + c]) {
        const start = c;
        while (c < qr.size && qr.modules[r * qr.size + c]) c++;
        parts.push(`M${start},${r}h${c - start}v1h-${c - start}z`);
      } else {
        c++;
      }
    }
  }
  return parts.join("");
}
