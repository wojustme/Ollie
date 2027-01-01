import test from "node:test";
import assert from "node:assert/strict";
import { encodeQrCode } from "../utils/qrcode.ts";
import {
  decodeQrFromGrayscale,
  decodeQrFromImageData,
  decodeQrMatrix,
  extractOlliePairingUri,
  isOlliePairingUri,
  reedSolomonCorrect,
} from "./qrDecoder.ts";

function renderQrToGrayscale(text, opts = {}) {
  const qr = encodeQrCode(text);
  const scale = opts.scale ?? 6;
  const quiet = opts.quiet ?? 4;
  const darkVal = opts.darkVal ?? 16;
  const lightVal = opts.lightVal ?? 242;
  const rotation = opts.rotation ?? 0;
  const skewX = opts.skewX ?? 0;

  const logical = qr.size + quiet * 2;
  const width = logical * scale + Math.abs(Math.round(skewX * logical * scale)) + 8;
  const height = logical * scale + 8;
  const gray = new Uint8ClampedArray(width * height);
  gray.fill(lightVal);

  const offsetX = skewX < 0 ? Math.abs(Math.round(skewX * logical * scale)) + 4 : 4;
  const offsetY = 4;

  const moduleAt = (r, c) => {
    const n = qr.size;
    let sr = r;
    let sc = c;
    if (rotation === 90) {
      sr = n - 1 - c;
      sc = r;
    } else if (rotation === 180) {
      sr = n - 1 - r;
      sc = n - 1 - c;
    } else if (rotation === 270) {
      sr = c;
      sc = n - 1 - r;
    }
    return qr.modules[sr * n + sc] ?? 0;
  };

  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (moduleAt(r, c) !== 1) continue;
      for (let dy = 0; dy < scale; dy++) {
        const py = offsetY + (r + quiet) * scale + dy;
        const shift = Math.round(skewX * (py - offsetY));
        for (let dx = 0; dx < scale; dx++) {
          const px = offsetX + (c + quiet) * scale + dx + shift;
          if (px >= 0 && px < width && py >= 0 && py < height) {
            gray[py * width + px] = darkVal;
          }
        }
      }
    }
  }

  return { qr, gray, width, height };
}

test("extractOlliePairingUri validates and preserves exact Base64 case", () => {
  const uri =
    "ollie://pair?v=1&id=inv-Ab92&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=MacBook%20Pro&ep=192.168.31.42:51820,10.0.1.8:51820#s=SecretToken_1234567890";
  assert.equal(isOlliePairingUri(uri), true);
  assert.equal(extractOlliePairingUri(`  ${uri}  `), uri);
  assert.equal(
    extractOlliePairingUri(
      "Scanned: OLLIE://PAIR?v=1&id=inv-1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&ep=192.168.1.5:51820#s=SecretToken_1234567890"
    ),
    "ollie://pair?v=1&id=inv-1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&ep=192.168.1.5:51820#s=SecretToken_1234567890"
  );
  assert.equal(
    extractOlliePairingUri(
      "ollie://pair/?v=1&id=inv-1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&ep=192.168.1.5:51820#s=SecretToken_1234567890"
    ),
    "ollie://pair?v=1&id=inv-1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&ep=192.168.1.5:51820#s=SecretToken_1234567890"
  );
  assert.equal(isOlliePairingUri("https://example.com"), false);
  assert.equal(isOlliePairingUri("ollie://pair?v=1&id=1&pk=short#s=short"), false);
  assert.equal(
    isOlliePairingUri("ollie://pair?v=1&id=1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345"),
    false
  );
});

test("decodeQrMatrix round-trips Version 1 and dense Version 8-10 Ollie pairing URIs", () => {
  const samples = [
    "hello-ollie",
    "ollie://pair?v=1&id=inv-9f3a21&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=MacBook%20Pro%20(%E5%B7%A5%E4%BD%9C)&ep=192.168.31.42:51820,10.0.1.8:51820#s=secret_128bit_token_value_99",
    "ollie://pair?v=1&id=inv-long-multi-nic-42&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=Studio-Mac-Ultra&ep=192.168.100.12:51820,172.16.20.44:51820,10.12.34.56:51820,192.168.88.19:51820#s=super_secret_one_time_pairing_token_xyz",
  ];
  for (const sample of samples) {
    const qr = encodeQrCode(sample);
    assert.equal(decodeQrMatrix(qr.modules, qr.size), sample);
  }
});

test("decodeQrMatrix recovers corrupted modules using Reed-Solomon error correction", () => {
  const uri =
    "ollie://pair?v=1&id=inv-rs-test&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=MacBook&ep=192.168.31.42:51820#s=secret_128bit_token_value";
  const qr = encodeQrCode(uri);
  const corrupted = new Uint8Array(qr.modules);
  // Flip 3 data modules in the lower-right data area
  corrupted[(qr.size - 2) * qr.size + (qr.size - 2)] ^= 1;
  corrupted[(qr.size - 3) * qr.size + (qr.size - 4)] ^= 1;
  corrupted[(qr.size - 5) * qr.size + (qr.size - 2)] ^= 1;

  assert.equal(decodeQrMatrix(corrupted, qr.size), uri);

  // Direct RS unit check: inject 3 byte errors in a 7-EC codeword block
  const cw = new Uint8Array(26);
  assert.equal(reedSolomonCorrect(cw, 7), true);
  cw[0] = 0x5a;
  cw[12] = 0xa5;
  cw[25] = 0xff;
  assert.equal(reedSolomonCorrect(cw, 7), true);
  for (const b of cw) assert.equal(b, 0);
});

test("decodeQrFromGrayscale decodes dense Ollie QR across rotations, skew, and low contrast", () => {
  const uri =
    "ollie://pair?v=1&id=inv-cam-1&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=MacBook%20Pro&ep=192.168.31.42:51820,10.0.1.8:51820#s=secret_128bit_token_value";

  for (const rotation of [0, 90, 180, 270]) {
    const rendered = renderQrToGrayscale(uri, { scale: 6, quiet: 4, rotation });
    assert.equal(
      decodeQrFromGrayscale(rendered.gray, rendered.width, rendered.height),
      uri,
      `failed at rotation ${rotation}`
    );
  }

  // Low-contrast + slight skew (simulating camera shot of a laptop screen)
  const skewed = renderQrToGrayscale(uri, {
    scale: 6,
    quiet: 4,
    darkVal: 72,
    lightVal: 196,
    skewX: 0.06,
  });
  assert.equal(decodeQrFromGrayscale(skewed.gray, skewed.width, skewed.height), uri);

  // Inverted dark-on-light vs light-on-dark
  const inverted = renderQrToGrayscale(uri, {
    scale: 6,
    quiet: 4,
    darkVal: 235,
    lightVal: 22,
  });
  assert.equal(decodeQrFromGrayscale(inverted.gray, inverted.width, inverted.height), uri);
});

test("decodeQrFromImageData decodes RGBA buffers cleanly", () => {
  const uri =
    "ollie://pair?v=1&id=inv-rgba&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345&host=OllieMac&ep=192.168.1.9:51820#s=secret_128bit_token_value";
  const { gray, width, height } = renderQrToGrayscale(uri, { scale: 5, quiet: 4 });
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    rgba[p] = gray[i];
    rgba[p + 1] = gray[i];
    rgba[p + 2] = gray[i];
    rgba[p + 3] = 255;
  }
  assert.equal(decodeQrFromImageData({ data: rgba, width, height }), uri);
});
