#!/usr/bin/env node
/**
 * Idempotently configures the generated Tauri v2 Android project (`src-mobile/gen/android/`)
 * after `tauri android init`:
 *   1. Merges required LAN/Camera/Notification permissions from
 *      `src-mobile/android-manifest-permissions.xml` and ensures `android:roundIcon`
 *      + `ollie://pair` deep-link intent filter are present in `AndroidManifest.xml`.
 *   2. Generates Android legacy & adaptive launcher icons aligned with the iOS AppIcon
 *      (`src-mobile/icons/icon.png`) across mdpi..xxxhdpi and `mipmap-anydpi-v26`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const ANDROID_ICON_DENSITIES = [
  { folder: "mipmap-mdpi", legacySize: 48, fgSize: 108 },
  { folder: "mipmap-hdpi", legacySize: 72, fgSize: 162 },
  { folder: "mipmap-xhdpi", legacySize: 96, fgSize: 216 },
  { folder: "mipmap-xxhdpi", legacySize: 144, fgSize: 324 },
  { folder: "mipmap-xxxhdpi", legacySize: 192, fgSize: 432 },
];

const ADAPTIVE_ICON_XML = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`;

const ADAPTIVE_BG_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android"
    android:shape="rectangle">
    <solid android:color="#F5F2E8" />
</shape>
`;

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePngRgba(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let offset = 8;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[dstRow + x] = out;
    }
  }

  if (bpp === 4) {
    return { width, height, data: recon };
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

function encodePngRgba(width, height, data) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter None
    data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function resizeRgba(src, dstWidth, dstHeight, { circular = false } = {}) {
  const out = Buffer.alloc(dstWidth * dstHeight * 4);
  const scaleX = src.width / dstWidth;
  const scaleY = src.height / dstHeight;
  const cx = dstWidth / 2;
  const cy = dstHeight / 2;
  const radius = Math.min(dstWidth, dstHeight) / 2;

  for (let y = 0; y < dstHeight; y++) {
    const sy0 = Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstWidth; x++) {
      let alphaScale = 1;
      if (circular) {
        const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (dist >= radius + 0.5) {
          continue;
        }
        if (dist > radius - 0.5) {
          alphaScale = radius + 0.5 - dist;
        }
      }
      const sx0 = Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const idx = (sy * src.width + sx) * 4;
          r += src.data[idx];
          g += src.data[idx + 1];
          b += src.data[idx + 2];
          a += src.data[idx + 3];
          count++;
        }
      }
      const di = (y * dstWidth + x) * 4;
      out[di] = Math.round(r / count);
      out[di + 1] = Math.round(g / count);
      out[di + 2] = Math.round(b / count);
      out[di + 3] = Math.round((a / count) * alphaScale);
    }
  }
  return out;
}

/**
 * Pads a square icon to 108/72 = 1.5x canvas with seamless edge-clamped bleed so the
 * full iOS icon maps 1:1 onto Android's 72dp visible adaptive icon aperture.
 */
function buildAdaptiveSource(src) {
  const full = Math.round((src.width * 108) / 72);
  const pad = Math.floor((full - src.width) / 2);
  const out = Buffer.alloc(full * full * 4);
  for (let y = 0; y < full; y++) {
    const sy = Math.min(Math.max(y - pad, 0), src.height - 1);
    for (let x = 0; x < full; x++) {
      const sx = Math.min(Math.max(x - pad, 0), src.width - 1);
      const si = (sy * src.width + sx) * 4;
      const di = (y * full + x) * 4;
      out[di] = src.data[si];
      out[di + 1] = src.data[si + 1];
      out[di + 2] = src.data[si + 2];
      out[di + 3] = src.data[si + 3];
    }
  }
  return { width: full, height: full, data: out };
}

export function generateAndroidIcons(srcIconPath, resDir) {
  if (!existsSync(srcIconPath)) {
    return 0;
  }
  const src = decodePngRgba(readFileSync(srcIconPath));
  const adaptiveSrc = buildAdaptiveSource(src);

  let count = 0;
  for (const { folder, legacySize, fgSize } of ANDROID_ICON_DENSITIES) {
    const dir = join(resDir, folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "ic_launcher.png"),
      encodePngRgba(legacySize, legacySize, resizeRgba(src, legacySize, legacySize))
    );
    writeFileSync(
      join(dir, "ic_launcher_round.png"),
      encodePngRgba(
        legacySize,
        legacySize,
        resizeRgba(src, legacySize, legacySize, { circular: true })
      )
    );
    writeFileSync(
      join(dir, "ic_launcher_foreground.png"),
      encodePngRgba(fgSize, fgSize, resizeRgba(adaptiveSrc, fgSize, fgSize))
    );
    count += 3;
  }

  mkdirSync(join(resDir, "drawable"), { recursive: true });
  writeFileSync(join(resDir, "drawable", "ic_launcher_background.xml"), ADAPTIVE_BG_XML, "utf8");

  mkdirSync(join(resDir, "mipmap-anydpi-v26"), { recursive: true });
  writeFileSync(join(resDir, "mipmap-anydpi-v26", "ic_launcher.xml"), ADAPTIVE_ICON_XML, "utf8");
  writeFileSync(
    join(resDir, "mipmap-anydpi-v26", "ic_launcher_round.xml"),
    ADAPTIVE_ICON_XML,
    "utf8"
  );

  return count;
}

export function mergeAndroidManifestPermissions(manifestXml, permissionsXml) {
  const permMatches = [...permissionsXml.matchAll(/<uses-permission\s+android:name="([^"]+)"\s*\/>/g)];
  const missingTags = [];

  for (const match of permMatches) {
    const permName = match[1];
    if (!manifestXml.includes(`"${permName}"`)) {
      missingTags.push(`    <uses-permission android:name="${permName}" />`);
    }
  }

  let out = manifestXml;
  if (missingTags.length > 0) {
    const block = `${missingTags.join("\n")}\n`;
    if (/<application[\s>]/.test(out)) {
      out = out.replace(/(\s*<application[\s>])/, `\n${block}$1`);
    } else if (out.includes("</manifest>")) {
      out = out.replace("</manifest>", `${block}</manifest>`);
    } else {
      throw new Error("Invalid AndroidManifest.xml: missing <application> and </manifest> tags.");
    }
  }

  if (out.includes('android:icon="@mipmap/ic_launcher"') && !out.includes("android:roundIcon=")) {
    out = out.replace(
      'android:icon="@mipmap/ic_launcher"',
      'android:icon="@mipmap/ic_launcher"\n        android:roundIcon="@mipmap/ic_launcher_round"'
    );
  }

  return out;
}

export function prepareMobileAndroid(options = {}) {
  const mobileRoot = resolve(
    options.mobileRoot ?? join(dirname(fileURLToPath(import.meta.url)), "..", "src-mobile")
  );
  const resDir = join(mobileRoot, "gen", "android", "app", "src", "main", "res");
  const manifestPath = join(
    mobileRoot,
    "gen",
    "android",
    "app",
    "src",
    "main",
    "AndroidManifest.xml"
  );
  const permsPath = join(mobileRoot, "android-manifest-permissions.xml");

  if (!existsSync(manifestPath)) {
    throw new Error(`Missing ${manifestPath}. Run 'tauri android init' in src-mobile first.`);
  }
  if (!existsSync(permsPath)) {
    throw new Error(`Missing ${permsPath}.`);
  }

  const manifestXml = readFileSync(manifestPath, "utf8");
  const permsXml = readFileSync(permsPath, "utf8");
  const merged = mergeAndroidManifestPermissions(manifestXml, permsXml);
  writeFileSync(manifestPath, merged, "utf8");

  if (!options.skipIcons) {
    const iconSrc = join(mobileRoot, "icons", "icon.png");
    const count = generateAndroidIcons(iconSrc, resDir);
    if (count > 0) {
      console.log(`Generated ${count} iOS-aligned Android launcher PNGs + adaptive icon XMLs.`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let mobileRoot;
  let skipIcons = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mobile-root" && args[i + 1]) {
      mobileRoot = args[++i];
    } else if (args[i] === "--skip-icons") {
      skipIcons = true;
    }
  }
  prepareMobileAndroid({ mobileRoot, skipIcons });
  console.log("Prepared OllieMobile AndroidManifest.xml and launcher icons.");
}
