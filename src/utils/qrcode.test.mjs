import assert from "node:assert/strict";
import test from "node:test";
import { encodeQrCode, qrMatrixToSvgPath } from "./qrcode.ts";

test("encodeQrCode builds valid finder, timing, dark module, and SVG path for pairing URIs", () => {
  const uri =
    "ollie://pair?v=1&fp=ollie%3A1F96%3AFF0B%3A051E%3A36C0&pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&ep=192.168.3.55%3A51820&name=MacBook#s=BBBBBBBBBBBBBBBBBBBBBB";
  const qr = encodeQrCode(uri);
  assert.ok(qr.version >= 6 && qr.version <= 10);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.equal(qr.modules.length, qr.size * qr.size);

  const at = (r, c) => qr.modules[r * qr.size + c];
  // Top-left 7x7 finder corners & center
  assert.equal(at(0, 0), 1);
  assert.equal(at(0, 6), 1);
  assert.equal(at(6, 0), 1);
  assert.equal(at(3, 3), 1);
  assert.equal(at(1, 1), 0);
  // Top-right & bottom-left centers
  assert.equal(at(3, qr.size - 4), 1);
  assert.equal(at(qr.size - 4, 3), 1);
  // Fixed dark module
  assert.equal(at(qr.size - 8, 8), 1);
  // Timing pattern alternation
  assert.equal(at(6, 8), 1);
  assert.equal(at(6, 9), 0);
  assert.equal(at(6, 10), 1);

  const path = qrMatrixToSvgPath(qr);
  assert.ok(path.startsWith("M0,0h7v1h-7z"));
});

test("encodeQrCode handles Version 1, Version 7+ (version bits), Version 10+ (16-bit byte count), and rejects oversized payloads", () => {
  const shortQr = encodeQrCode("ollie://pair");
  assert.equal(shortQr.version, 1);
  assert.equal(shortQr.size, 21);

  const v7Uri = `ollie://pair?v=1&id=inv_01&pk=${"A".repeat(43)}&ep=192.168.1.10:51820&ep=10.0.0.2:51820#s=${"B".repeat(24)}`;
  const v7Qr = encodeQrCode(v7Uri);
  assert.ok(v7Qr.version >= 7 && v7Qr.version <= 9);
  assert.equal(v7Qr.modules.length, v7Qr.size * v7Qr.size);

  const longUri = `ollie://pair?v=1&id=inv_long&host=${encodeURIComponent("测试开发机-MacBook-Pro")}&pk=${"C".repeat(43)}&ep=192.168.31.42:51820&ep=10.12.34.56:51820&ep=172.16.8.9:51820&note=${"X".repeat(120)}#s=${"D".repeat(32)}`;
  const longQr = encodeQrCode(longUri);
  assert.ok(longQr.version >= 10 && longQr.version <= 14);
  assert.equal(longQr.size, longQr.version * 4 + 17);
  assert.ok(qrMatrixToSvgPath(longQr).length > 100);

  assert.throws(() => encodeQrCode("Z".repeat(500)), /too long/i);
});

test("encodeQrCode writes matching format bits and valid Version 7..14 version-info BCH bits across all versions 1..14", () => {
  const capacities = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458];
  const tlFmtCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];

  for (let idx = 0; idx < capacities.length; idx++) {
    const expectedVersion = idx + 1;
    const len = capacities[idx];
    const qr = encodeQrCode("Q".repeat(len));
    assert.equal(qr.version, expectedVersion, `capacity ${len} should select v${expectedVersion}`);
    assert.equal(qr.size, expectedVersion * 4 + 17);

    const at = (r, c) => qr.modules[r * qr.size + c];

    // Both copies of the 15-bit format info must match and have valid BCH(15,5) remainder & ECC Level L (01)
    let fmtA = 0;
    for (const [r, c] of tlFmtCoords) fmtA = (fmtA << 1) | at(r, c);
    let fmtB = 0;
    for (let i = 0; i < 7; i++) fmtB = (fmtB << 1) | at(qr.size - 1 - i, 8);
    for (let i = 0; i < 8; i++) fmtB = (fmtB << 1) | at(8, qr.size - 8 + i);
    assert.equal(fmtA, fmtB, `v${expectedVersion} format copies must match`);

    const unmaskedFmt = fmtA ^ 0x5412;
    assert.equal((unmaskedFmt >> 13) & 0b11, 0b01, `v${expectedVersion} must encode ECC Level L`);
    let fmtRem = unmaskedFmt;
    for (let bit = 14; bit >= 10; bit--) {
      if ((fmtRem >> bit) & 1) fmtRem ^= 0x537 << (bit - 10);
    }
    assert.equal(fmtRem, 0, `v${expectedVersion} format BCH remainder must be 0`);

    // Versions >= 7: both copies of 18-bit version info must match and have valid Golay(18,6) BCH remainder
    if (expectedVersion >= 7) {
      let verA = 0;
      let verB = 0;
      for (let i = 0; i < 18; i++) {
        const a = Math.floor(i / 3);
        const b = qr.size - 11 + (i % 3);
        verA |= at(a, b) << i;
        verB |= at(b, a) << i;
      }
      assert.equal(verA, verB, `v${expectedVersion} version info copies must match`);
      assert.equal(verA >> 12, expectedVersion, `v${expectedVersion} version info must encode version number`);
      let verRem = verA;
      for (let bit = 17; bit >= 12; bit--) {
        if ((verRem >> bit) & 1) verRem ^= 0x1f25 << (bit - 12);
      }
      assert.equal(verRem, 0, `v${expectedVersion} version BCH remainder must be 0`);
    }
  }
});
