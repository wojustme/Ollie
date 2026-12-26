#!/usr/bin/env node
// Pure Node.js 22 packager for the Ollie Browser Bridge Chrome Extension (MV3).
// Builds deterministic .zip and valid CRX3 .crx artifacts with zero extra npm dependencies.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const BUILTIN_EXTENSION_ID = "ibljclceabclpfcnffhfimhpcbcddmon";

export const RUNTIME_EXTENSION_FILES = Object.freeze([
  "_locales/en/messages.json",
  "_locales/zh_CN/messages.json",
  "icons/icon-128.png",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "manifest.json",
  "src/background.js",
  "src/cdp-router.js",
  "src/popup.css",
  "src/popup.html",
  "src/popup.js",
  "src/protocol.js",
]);

const CRX3_MAGIC = Buffer.from("Cr24", "ascii");
const CRX3_VERSION = 3;
const CRX3_SIGNED_DATA_PREFIX = Buffer.from("CRX3 SignedData\x00", "ascii");

const EXCLUDED_TOP_LEVEL = new Set(["tsconfig.json", "tests"]);
const EXCLUDED_RELATIVE_PATHS = new Set(["src/chrome.d.ts"]);
const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db"]);

// Deterministic DOS timestamp: 1980-01-01 00:00:00
const DETERMINISTIC_DOS_TIME = 0x0000;
const DETERMINISTIC_DOS_DATE = 0x0021;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard IEEE 802.3 CRC-32 (unsigned 32-bit integer).
 * @param {Uint8Array} data
 * @returns {number}
 */
export function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Derive Chrome's 32-character `a..p` Extension ID from a SubjectPublicKeyInfo DER buffer.
 * @param {Uint8Array} spkiDer
 * @returns {string}
 */
export function deriveExtensionIdFromSpki(spkiDer) {
  const digest = crypto.createHash("sha256").update(spkiDer).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

/**
 * Parse and validate `manifest.json`'s `"key"` (Base64 RSA >= 2048-bit SPKI DER).
 * @param {Record<string, unknown>} manifest
 * @returns {{ spkiDer: Buffer; extensionId: string }}
 */
export function parseManifestPublicKey(manifest) {
  if (typeof manifest.key !== "string" || manifest.key.trim().length === 0) {
    throw new Error('extensions/ollie-chrome/manifest.json is missing a valid "key" field');
  }
  const normalizedB64 = manifest.key.replace(/\s+/g, "");
  const spkiDer = Buffer.from(normalizedB64, "base64");
  if (spkiDer.length === 0 || spkiDer.toString("base64") !== normalizedB64) {
    throw new Error('extensions/ollie-chrome/manifest.json "key" is not valid base64');
  }

  let keyObj;
  try {
    keyObj = crypto.createPublicKey({
      key: spkiDer,
      format: "der",
      type: "spki",
    });
  } catch (err) {
    throw new Error(
      `extensions/ollie-chrome/manifest.json "key" is not valid SPKI DER: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (keyObj.asymmetricKeyType !== "rsa") {
    throw new Error(`Expected RSA public key in manifest.json, got ${String(keyObj.asymmetricKeyType)}`);
  }
  const modulusLength = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < 2048) {
    throw new Error(`Expected >= 2048-bit RSA key in manifest.json, got ${modulusLength} bits`);
  }

  return {
    spkiDer,
    extensionId: deriveExtensionIdFromSpki(spkiDer),
  };
}

/**
 * Extract `[workspace.package]` version from `Cargo.toml`.
 * @param {string} cargoToml
 * @returns {string}
 */
export function parseWorkspaceCargoVersion(cargoToml) {
  const lines = cargoToml.split(/\r?\n/);
  let inWorkspacePackage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inWorkspacePackage = trimmed === "[workspace.package]";
      continue;
    }
    if (inWorkspacePackage) {
      const match = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (match && match[1]) {
        return match[1];
      }
    }
  }
  throw new Error("Could not find [workspace.package] version in Cargo.toml");
}

/**
 * Read version numbers across all 4 Ollie manifests.
 * @param {string} repoRoot
 */
export function readWorkspaceVersions(repoRoot) {
  const pkgPath = path.join(repoRoot, "package.json");
  const cargoPath = path.join(repoRoot, "Cargo.toml");
  const tauriPath = path.join(repoRoot, "src-tauri", "tauri.conf.json");
  const manifestPath = path.join(repoRoot, "extensions", "ollie-chrome", "manifest.json");

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const cargo = fs.readFileSync(cargoPath, "utf8");
  const tauri = JSON.parse(fs.readFileSync(tauriPath, "utf8"));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  return {
    packageJson: String(pkg.version ?? ""),
    cargoToml: parseWorkspaceCargoVersion(cargo),
    tauriConf: String(tauri.version ?? ""),
    extensionManifest: String(manifest.version ?? ""),
    manifest,
  };
}

/**
 * Validate version consistency across all 4 manifests and verify `BUILTIN_EXTENSION_ID`.
 * @param {string} repoRoot
 * @param {string} [expectedVersion]
 */
export function validateExtensionProject(repoRoot, expectedVersion) {
  const versions = readWorkspaceVersions(repoRoot);
  const { packageJson, cargoToml, tauriConf, extensionManifest, manifest } = versions;

  const uniqueVersions = new Set([
    packageJson,
    cargoToml,
    tauriConf,
    extensionManifest,
  ]);
  if (uniqueVersions.size !== 1 || !packageJson) {
    throw new Error(
      `Version mismatch across manifests: package.json=${packageJson}, Cargo.toml=${cargoToml}, tauri.conf.json=${tauriConf}, manifest.json=${extensionManifest}`,
    );
  }
  if (expectedVersion && expectedVersion !== packageJson) {
    throw new Error(
      `Requested --version ${expectedVersion} does not match manifest version ${packageJson}`,
    );
  }

  const { spkiDer, extensionId } = parseManifestPublicKey(manifest);
  if (extensionId !== BUILTIN_EXTENSION_ID) {
    throw new Error(
      `manifest.json "key" derives extension ID ${extensionId}, expected BUILTIN_EXTENSION_ID ${BUILTIN_EXTENSION_ID}`,
    );
  }

  // If the Rust backend module exists, verify its BUILTIN_EXTENSION_ID constant matches too.
  const rustExtPath = path.join(
    repoRoot,
    "crates",
    "ollie-engine",
    "src",
    "chrome_extension.rs",
  );
  if (fs.existsSync(rustExtPath)) {
    const rustSource = fs.readFileSync(rustExtPath, "utf8");
    const match = /BUILTIN_EXTENSION_ID\s*:\s*&str\s*=\s*"([a-p]{32})"/.exec(
      rustSource,
    );
    if (match && match[1] !== extensionId) {
      throw new Error(
        `Rust chrome_extension.rs BUILTIN_EXTENSION_ID (${match[1]}) does not match manifest.json derived ID (${extensionId})`,
      );
    }
  }

  return {
    version: packageJson,
    spkiDer,
    extensionId,
    manifest,
  };
}

/**
 * Collect all runtime files under `extensions/ollie-chrome/` in deterministic sorted order.
 * Excludes `tsconfig.json`, `src/chrome.d.ts`, `tests/`, and OS metadata files.
 * @param {string} extensionDir
 * @returns {{ relativePath: string; data: Buffer }[]}
 */
export function collectExtensionFiles(extensionDir) {
  /** @type {{ relativePath: string; data: Buffer }[]} */
  const entries = [];

  /** @param {string} currentDir @param {string} relPrefix */
  function walk(currentDir, relPrefix) {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
      if (IGNORED_BASENAMES.has(dirent.name)) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const topSegment = relPath.split("/")[0];
      if (EXCLUDED_TOP_LEVEL.has(topSegment) || EXCLUDED_RELATIVE_PATHS.has(relPath)) {
        continue;
      }

      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath, relPath);
      } else if (dirent.isFile()) {
        entries.push({
          relativePath: relPath,
          data: fs.readFileSync(fullPath),
        });
      }
    }
  }

  walk(extensionDir, "");
  entries.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  const actualPaths = entries.map((e) => e.relativePath);
  for (const required of RUNTIME_EXTENSION_FILES) {
    if (!actualPaths.includes(required)) {
      throw new Error(`Missing required runtime extension file: ${required}`);
    }
  }

  return entries;
}

/**
 * Build a deterministic ZIP archive with valid CRC-32 and Central Directory.
 * @param {{ relativePath: string; data: Buffer }[]} entries
 * @returns {Buffer}
 */
export function createDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let localOffset = 0;

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.relativePath, "utf8");
    const uncompressed = entry.data;
    const deflated = zlib.deflateRawSync(uncompressed, { level: 9 });
    const useDeflate = deflated.length < uncompressed.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : uncompressed;
    const checksum = crc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 10);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBytes, payload);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix, spec 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 12);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs (-rw-r--r--)
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, nameBytes);
    localOffset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Encode an unsigned integer as Protobuf base-128 varint.
 * @param {number} value
 * @returns {Buffer}
 */
function encodeVarint(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid protobuf varint: ${value}`);
  }
  const bytes = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v & 0x7f);
  return Buffer.from(bytes);
}

/**
 * Decode a Protobuf base-128 varint starting at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ value: number; nextOffset: number }}
 */
function decodeVarint(buf, offset) {
  let result = 0;
  let multiplier = 1;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos];
    pos += 1;
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    multiplier *= 128;
    if (multiplier > 2 ** 53) {
      throw new Error("Protobuf varint overflow");
    }
  }
  throw new Error("Truncated protobuf varint");
}

/**
 * Encode a length-delimited Protobuf field (wire type 2).
 * @param {number} fieldNumber
 * @param {Buffer} payload
 * @returns {Buffer}
 */
function encodeLengthDelimitedField(fieldNumber, payload) {
  const tag = encodeVarint(fieldNumber * 8 + 2);
  const length = encodeVarint(payload.length);
  return Buffer.concat([tag, length, payload]);
}

/**
 * Decode all length-delimited Protobuf fields in a message buffer.
 * @param {Buffer} buf
 * @returns {{ fieldNumber: number; data: Buffer }[]}
 */
function decodeLengthDelimitedFields(buf) {
  /** @type {{ fieldNumber: number; data: Buffer }[]} */
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset);
    offset = tag.nextOffset;
    const wireType = tag.value & 0x07;
    const fieldNumber = Math.floor(tag.value / 8);
    if (wireType !== 2) {
      throw new Error(
        `Unexpected protobuf wire type ${wireType} for field ${fieldNumber}`,
      );
    }
    const len = decodeVarint(buf, offset);
    offset = len.nextOffset;
    const end = offset + len.value;
    if (end > buf.length) {
      throw new Error(`Truncated protobuf field ${fieldNumber}`);
    }
    fields.push({ fieldNumber, data: buf.subarray(offset, end) });
    offset = end;
  }
  return fields;
}

/**
 * Parse a private key from `CHROME_EXTENSION_PEM` (supports raw PEM or Base64-encoded PEM).
 * @param {string} rawEnv
 * @returns {crypto.KeyObject}
 */
export function parsePrivateKeyFromEnv(rawEnv) {
  const trimmed = rawEnv.trim();
  const pemText = trimmed.includes("-----BEGIN")
    ? trimmed
    : Buffer.from(trimmed.replace(/\s+/g, ""), "base64").toString("utf8").trim();

  if (!pemText.includes("-----BEGIN")) {
    throw new Error(
      "CHROME_EXTENSION_PEM does not contain a valid PEM private key (raw or base64)",
    );
  }
  return crypto.createPrivateKey(pemText);
}

/**
 * Build a Chromium-compliant CRX3 package buffer from a ZIP archive and RSA keypair.
 * @param {Buffer} zipBytes
 * @param {{ privateKey: crypto.KeyObject; spkiDer: Buffer }} signingKey
 * @returns {Buffer}
 */
export function createCrx3(zipBytes, signingKey) {
  const crxId = crypto
    .createHash("sha256")
    .update(signingKey.spkiDer)
    .digest()
    .subarray(0, 16);

  // message SignedData { optional bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimitedField(1, crxId);

  const signedDataLenBuf = Buffer.alloc(4);
  signedDataLenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedDataLenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBytes);
  const signature = signer.sign(signingKey.privateKey);

  // message AsymmetricKeyProof { optional bytes public_key = 1; optional bytes signature = 2; }
  const proof = Buffer.concat([
    encodeLengthDelimitedField(1, signingKey.spkiDer),
    encodeLengthDelimitedField(2, signature),
  ]);

  // message CrxFileHeader {
  //   repeated AsymmetricKeyProof sha256_with_rsa = 2;
  //   optional bytes signed_header_data = 10000;
  // }
  const crxHeader = Buffer.concat([
    encodeLengthDelimitedField(2, proof),
    encodeLengthDelimitedField(10000, signedHeaderData),
  ]);

  const prefix = Buffer.alloc(12);
  CRX3_MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(CRX3_VERSION, 4);
  prefix.writeUInt32LE(crxHeader.length, 8);

  return Buffer.concat([prefix, crxHeader, zipBytes]);
}

/**
 * Parse and cryptographically verify a CRX3 buffer.
 * @param {Buffer} crxBytes
 */
export function parseAndVerifyCrx3(crxBytes) {
  if (crxBytes.length < 12) {
    throw new Error("CRX3 file is too short");
  }
  const magic = crxBytes.subarray(0, 4).toString("ascii");
  if (magic !== "Cr24") {
    throw new Error(`Invalid CRX magic: ${magic}`);
  }
  const version = crxBytes.readUInt32LE(4);
  if (version !== 3) {
    throw new Error(`Unsupported CRX version: ${version}`);
  }
  const headerLength = crxBytes.readUInt32LE(8);
  const headerEnd = 12 + headerLength;
  if (headerEnd > crxBytes.length) {
    throw new Error("CRX3 header length exceeds file size");
  }

  const headerBytes = crxBytes.subarray(12, headerEnd);
  const zipBytes = crxBytes.subarray(headerEnd);

  const headerFields = decodeLengthDelimitedFields(headerBytes);
  /** @type {{ publicKey: Buffer; signature: Buffer }[]} */
  const rsaProofs = [];
  /** @type {Buffer | null} */
  let signedHeaderData = null;

  for (const field of headerFields) {
    if (field.fieldNumber === 2) {
      const proofFields = decodeLengthDelimitedFields(field.data);
      const publicKey = proofFields.find((f) => f.fieldNumber === 1)?.data;
      const signature = proofFields.find((f) => f.fieldNumber === 2)?.data;
      if (!publicKey || !signature) {
        throw new Error("Malformed CRX3 AsymmetricKeyProof");
      }
      rsaProofs.push({ publicKey, signature });
    } else if (field.fieldNumber === 10000) {
      signedHeaderData = field.data;
    }
  }

  if (rsaProofs.length === 0 || !signedHeaderData) {
    throw new Error("CRX3 header missing sha256_with_rsa proof or signed_header_data");
  }

  const signedFields = decodeLengthDelimitedFields(signedHeaderData);
  const crxId = signedFields.find((f) => f.fieldNumber === 1)?.data;
  if (!crxId || crxId.length !== 16) {
    throw new Error("CRX3 SignedData missing 16-byte crx_id");
  }

  const primaryProof = rsaProofs[0];
  const expectedCrxId = crypto
    .createHash("sha256")
    .update(primaryProof.publicKey)
    .digest()
    .subarray(0, 16);
  if (!crxId.equals(expectedCrxId)) {
    throw new Error("CRX3 crx_id does not match sha256(public_key)[0..16]");
  }

  const signedDataLenBuf = Buffer.alloc(4);
  signedDataLenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const publicKeyObj = crypto.createPublicKey({
    key: primaryProof.publicKey,
    format: "der",
    type: "spki",
  });
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(CRX3_SIGNED_DATA_PREFIX);
  verifier.update(signedDataLenBuf);
  verifier.update(signedHeaderData);
  verifier.update(zipBytes);
  const verified = verifier.verify(publicKeyObj, primaryProof.signature);
  if (!verified) {
    throw new Error("CRX3 RSA-SHA256 signature verification failed");
  }

  return {
    magic,
    version,
    headerLength,
    crxId,
    extensionId: deriveExtensionIdFromSpki(primaryProof.publicKey),
    publicKey: primaryProof.publicKey,
    signature: primaryProof.signature,
    zipBytes,
    verified,
  };
}

/**
 * Locate the TypeScript compiler (`tsc`) script in local `node_modules`, git common worktree root, or PATH.
 * @param {string} repoRoot
 */
function runExtensionTypecheck(repoRoot) {
  const tsconfigPath = path.join(
    repoRoot,
    "extensions",
    "ollie-chrome",
    "tsconfig.json",
  );
  const candidates = [
    path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"),
  ];

  // Support git worktrees whose node_modules live in the main repo root.
  const gitCommon = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (gitCommon.status === 0 && gitCommon.stdout.trim()) {
    const commonDir = path.resolve(repoRoot, gitCommon.stdout.trim());
    const mainRoot = path.dirname(commonDir);
    candidates.push(
      path.join(mainRoot, "node_modules", "typescript", "bin", "tsc"),
    );
  }

  const tscScript = candidates.find((candidate) => fs.existsSync(candidate));
  const result = tscScript
    ? spawnSync(process.execPath, [tscScript, "-p", tsconfigPath], {
        cwd: repoRoot,
        stdio: "inherit",
      })
    : spawnSync("tsc", ["-p", tsconfigPath], {
        cwd: repoRoot,
        stdio: "inherit",
        shell: process.platform === "win32",
      });

  if (result.error) {
    throw new Error(`Failed to execute tsc: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`TypeScript check failed for ${tsconfigPath} (exit ${result.status})`);
  }
}

/**
 * Build `Ollie_${version}_chrome_extension.zip` and `Ollie_${version}_chrome_extension.crx`.
 *
 * @param {{
 *   repoRoot: string;
 *   outDir?: string;
 *   version?: string;
 *   skipTypecheck?: boolean;
 *   pemEnv?: string;
 *   silent?: boolean;
 * }} options
 */
export function buildChromeExtension(options) {
  const repoRoot = path.resolve(options.repoRoot);
  const outDir = path.resolve(repoRoot, options.outDir ?? "dist");
  const { version, spkiDer: manifestSpkiDer, extensionId } =
    validateExtensionProject(repoRoot, options.version);

  if (!options.skipTypecheck) {
    runExtensionTypecheck(repoRoot);
  }

  const extensionDir = path.join(repoRoot, "extensions", "ollie-chrome");
  const files = collectExtensionFiles(extensionDir);
  const zipBytes = createDeterministicZip(files);

  const rawPem =
    options.pemEnv !== undefined
      ? options.pemEnv
      : process.env.CHROME_EXTENSION_PEM;

  /** @type {crypto.KeyObject} */
  let privateKey;
  /** @type {Buffer} */
  let signingSpkiDer;
  let ephemeralSigningKey = false;

  if (rawPem && rawPem.trim().length > 0) {
    privateKey = parsePrivateKeyFromEnv(rawPem);
    signingSpkiDer = /** @type {Buffer} */ (
      crypto
        .createPublicKey(privateKey)
        .export({ type: "spki", format: "der" })
    );
    if (!signingSpkiDer.equals(manifestSpkiDer)) {
      const pemId = deriveExtensionIdFromSpki(signingSpkiDer);
      throw new Error(
        `CHROME_EXTENSION_PEM public key (ID ${pemId}) does not match manifest.json "key" (ID ${extensionId})`,
      );
    }
  } else {
    const generated = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    privateKey = generated.privateKey;
    signingSpkiDer = /** @type {Buffer} */ (
      generated.publicKey.export({ type: "spki", format: "der" })
    );
    ephemeralSigningKey = true;
  }

  const crxBytes = createCrx3(zipBytes, { privateKey, spkiDer: signingSpkiDer });
  parseAndVerifyCrx3(crxBytes);

  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, `Ollie_${version}_chrome_extension.zip`);
  const crxPath = path.join(outDir, `Ollie_${version}_chrome_extension.crx`);
  fs.writeFileSync(zipPath, zipBytes);
  fs.writeFileSync(crxPath, crxBytes);

  if (!options.silent) {
    const keyNote = ephemeralSigningKey
      ? "ephemeral RSA-2048 key (CHROME_EXTENSION_PEM unset)"
      : "CHROME_EXTENSION_PEM (verified against manifest.json key)";
    console.log(
      `[build-chrome-extension] Built v${version} (ID: ${extensionId}, ${files.length} files, CRX3 signed with ${keyNote})`,
    );
    console.log(`  ZIP: ${zipPath} (${zipBytes.length} bytes)`);
    console.log(`  CRX: ${crxPath} (${crxBytes.length} bytes)`);
  }

  return {
    version,
    extensionId,
    zipPath,
    crxPath,
    fileCount: files.length,
    ephemeralSigningKey,
  };
}

/**
 * Parse CLI arguments for `scripts/build-chrome-extension.mjs`.
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  /** @type {{ outDir: string; version?: string; skipTypecheck: boolean; help: boolean }} */
  const args = {
    outDir: "dist",
    skipTypecheck: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--skip-typecheck") {
      args.skipTypecheck = true;
    } else if (token === "--out-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--out-dir requires a directory argument");
      args.outDir = next;
    } else if (token.startsWith("--out-dir=")) {
      args.outDir = token.slice("--out-dir=".length);
    } else if (token === "--version") {
      const next = argv[++i];
      if (!next) throw new Error("--version requires a version argument");
      args.version = next;
    } else if (token.startsWith("--version=")) {
      args.version = token.slice("--version=".length);
    } else {
      throw new Error(`Unknown CLI option: ${token}`);
    }
  }

  return args;
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(
        "Usage: node scripts/build-chrome-extension.mjs [--out-dir <dir>] [--version <ver>] [--skip-typecheck]",
      );
      process.exit(0);
    }
    const repoRoot = path.resolve(path.dirname(currentFile), "..");
    buildChromeExtension({
      repoRoot,
      outDir: cli.outDir,
      version: cli.version,
      skipTypecheck: cli.skipTypecheck,
    });
  } catch (err) {
    console.error(
      `[build-chrome-extension] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
