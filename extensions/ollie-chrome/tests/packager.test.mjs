import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_EXTENSION_ID,
  RUNTIME_EXTENSION_FILES,
  buildChromeExtension,
  crc32,
  createCrx3,
  deriveExtensionIdFromSpki,
  parseAndVerifyCrx3,
  parsePrivateKeyFromEnv,
  validateExtensionProject,
} from "../../../scripts/build-chrome-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Pure-Node ZIP Central Directory parser & CRC-32 verifier.
 * @param {Buffer} zipBuf
 */
function parseAndVerifyZip(zipBuf) {
  // Locate End of Central Directory signature (0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP missing EOCD signature");

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  assert.equal(centralOffset + centralSize, eocdOffset);

  /** @type {Map<string, Buffer>} */
  const files = new Map();
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50, "Central directory signature");
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // Verify local file header
    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "Local header signature");
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = zipBuf.subarray(dataStart, dataStart + compressedSize);

    const content =
      method === 0
        ? Buffer.from(rawSlice)
        : method === 8
          ? zlib.inflateRawSync(rawSlice)
          : assert.fail(`Unexpected ZIP compression method: ${method}`);

    assert.equal(content.length, uncompressedSize, `Uncompressed size for ${name}`);
    assert.equal(crc32(content), expectedCrc, `CRC-32 mismatch for ${name}`);
    files.set(name, content);
  }

  return files;
}

describe("build-chrome-extension packager", () => {
  it("validates 4-manifest version consistency and deterministic BUILTIN_EXTENSION_ID", () => {
    const info = validateExtensionProject(REPO_ROOT);
    assert.match(info.version, /^\d+\.\d+\.\d+/);
    assert.equal(info.extensionId, BUILTIN_EXTENSION_ID);
    assert.match(info.extensionId, /^[a-p]{32}$/);

    assert.throws(
      () => validateExtensionProject(REPO_ROOT, "99.99.99"),
      /does not match manifest version/,
    );
  });

  it("produces deterministic .zip (manifest.json at root, dev files excluded) and valid CRX3 .crx", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ollie-ext-pack-"));
    try {
      const first = buildChromeExtension({
        repoRoot: REPO_ROOT,
        outDir: tmpDir,
        skipTypecheck: true,
        pemEnv: "",
        silent: true,
      });

      assert.equal(first.extensionId, BUILTIN_EXTENSION_ID);
      assert.equal(first.ephemeralSigningKey, true);
      assert.equal(first.fileCount, RUNTIME_EXTENSION_FILES.length);

      const zipBytes1 = fs.readFileSync(first.zipPath);
      const crxBytes1 = fs.readFileSync(first.crxPath);

      // Re-run and verify ZIP output is byte-for-byte deterministic.
      const second = buildChromeExtension({
        repoRoot: REPO_ROOT,
        outDir: tmpDir,
        skipTypecheck: true,
        pemEnv: "",
        silent: true,
      });
      const zipBytes2 = fs.readFileSync(second.zipPath);
      assert.equal(
        crypto.createHash("sha256").update(zipBytes1).digest("hex"),
        crypto.createHash("sha256").update(zipBytes2).digest("hex"),
        "ZIP archive must be deterministic",
      );

      // Pure-Node ZIP parsing & CRC-32 validation
      const zipFiles = parseAndVerifyZip(zipBytes1);
      assert.deepEqual(
        Array.from(zipFiles.keys()).sort(),
        [...RUNTIME_EXTENSION_FILES].sort(),
      );
      assert.ok(zipFiles.has("manifest.json"), "manifest.json must be at ZIP root");
      assert.equal(zipFiles.has("tsconfig.json"), false);
      assert.equal(zipFiles.has("src/chrome.d.ts"), false);
      for (const name of zipFiles.keys()) {
        assert.ok(!name.startsWith("tests/"), `tests/ must be excluded: ${name}`);
      }

      // Compare every unpacked file byte-for-byte against extensions/ollie-chrome/
      for (const [relPath, content] of zipFiles) {
        const disk = fs.readFileSync(
          path.join(REPO_ROOT, "extensions", "ollie-chrome", relPath),
        );
        assert.equal(content.equals(disk), true, `Mismatch for ${relPath}`);
      }

      // Also verify with system `unzip -t` when installed (macOS / Linux CI).
      const unzipCheck = spawnSync("unzip", ["-t", first.zipPath], {
        encoding: "utf8",
      });
      if (!unzipCheck.error) {
        assert.equal(
          unzipCheck.status,
          0,
          `unzip -t failed: ${unzipCheck.stderr || unzipCheck.stdout}`,
        );
      }

      // Parse & cryptographically verify CRX3 header + RSA-SHA256 signature + embedded ZIP.
      const parsedCrx = parseAndVerifyCrx3(crxBytes1);
      assert.equal(parsedCrx.magic, "Cr24");
      assert.equal(parsedCrx.version, 3);
      assert.equal(parsedCrx.verified, true);
      assert.equal(parsedCrx.crxId.length, 16);
      assert.match(parsedCrx.extensionId, /^[a-p]{32}$/);
      assert.equal(
        parsedCrx.zipBytes.equals(zipBytes1),
        true,
        "CRX3 embedded payload must equal the ZIP archive",
      );
      // Also verify CLI execution with --out-dir, --version, and --skip-typecheck
      const cliOutDir = path.join(tmpDir, "cli-out");
      const cliRun = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts", "build-chrome-extension.mjs"),
          "--out-dir",
          cliOutDir,
          "--version",
          first.version,
          "--skip-typecheck",
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(cliRun.status, 0, `CLI failed: ${cliRun.stderr || cliRun.stdout}`);
      assert.equal(
        fs.existsSync(path.join(cliOutDir, `Ollie_${first.version}_chrome_extension.zip`)),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(cliOutDir, `Ollie_${first.version}_chrome_extension.crx`)),
        true,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports raw and base64 CHROME_EXTENSION_PEM parsing and rejects mismatched keys", () => {
    const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rawPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const b64Pem = Buffer.from(rawPem, "utf8").toString("base64");
    const spkiDer = pair.publicKey.export({ type: "spki", format: "der" });

    const fromRaw = parsePrivateKeyFromEnv(rawPem);
    const fromB64 = parsePrivateKeyFromEnv(b64Pem);
    assert.equal(
      crypto.createPublicKey(fromRaw).export({ type: "spki", format: "der" }).equals(spkiDer),
      true,
    );
    assert.equal(
      crypto.createPublicKey(fromB64).export({ type: "spki", format: "der" }).equals(spkiDer),
      true,
    );

    // Sign a synthetic ZIP and verify CRX3 matches derived extension ID.
    const crx = createCrx3(Buffer.from("PK\x05\x06" + "\x00".repeat(18), "binary"), {
      privateKey: fromB64,
      spkiDer,
    });
    const verified = parseAndVerifyCrx3(crx);
    assert.equal(verified.extensionId, deriveExtensionIdFromSpki(spkiDer));
    assert.equal(verified.verified, true);

    // Passing an unrelated CHROME_EXTENSION_PEM when building the repo extension must fail fast.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ollie-ext-mismatch-"));
    try {
      assert.throws(
        () =>
          buildChromeExtension({
            repoRoot: REPO_ROOT,
            outDir: tmpDir,
            skipTypecheck: true,
            pemEnv: rawPem,
            silent: true,
          }),
        /does not match manifest\.json/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
