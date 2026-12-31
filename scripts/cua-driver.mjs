// Pin archives from the upstream release SHA256SUMS. Never download code at app startup.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const version = "0.89.0";
const releases = new Map([
  ["aarch64-apple-darwin", ["darwin-arm64", "fe4e5cc713a14f070a1af2ad6ee6728e01d15fd35ed4a4e2c7b7474ea15676e2"]],
  ["x86_64-apple-darwin", ["darwin-x86_64", "ceec71b9d452c764c6a80660b2d831944bf04c03f507993f903b38bf7a28b2db"]],
  ["x86_64-pc-windows-msvc", ["windows-x86_64", "505c4d247b669e1b768a0e045463e8cb812221d55b943c35e5e00d91014da0cd"]],
]);
const root = fileURLToPath(new URL("../", import.meta.url));

export function prepareCua(target) {
  const release = releases.get(target);
  if (!release) throw new Error("No pinned Cua Driver for " + target);
  const [platform, digest] = release;
  const windows = platform.startsWith("windows");
  const base = `cua-driver-rs-${version}-${platform}-cli`;
  const archive = base + (windows ? ".zip" : ".tar.gz");
  const cache = join(root, "target", "cua-driver");
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, "stage-"));
  const cached = join(cache, archive);
  try {
    if (!existsSync(cached)) {
      const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/${archive}`;
      const download = join(staging, archive);
      execFileSync("curl", ["-fLSs", "--retry", "3", "--max-time", "180", "-o", download, url], { stdio: "inherit" });
      renameSync(download, cached);
    }
    if (createHash("sha256").update(readFileSync(cached)).digest("hex") !== digest) {
      rmSync(cached);
      throw new Error("Cua Driver checksum mismatch for " + archive);
    }
    // macOS and Windows both ship bsdtar (including ZIP support).
    const tar = process.platform === "win32"
      ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
    execFileSync(tar, ["-xf", cached, "-C", staging]);
    const src = join(staging, base);
    const bin = join(root, "src-tauri", "binaries", target);
    mkdirSync(bin, { recursive: true });
    const prefix = "binaries/" + target + "/";
    const names = windows ? ["cua-driver", "cua-driver-uia"] : ["cua-driver"];
    for (const name of names) {
      const path = windows ? name + ".exe" : "CuaDriver.app/Contents/MacOS/cua-driver";
      const dest = join(bin, name + "-" + target + (windows ? ".exe" : ""));
      copyFileSync(join(src, path), dest);
      chmodSync(dest, 0o755);
    }
    const resources = {};
    for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      copyFileSync(join(src, file), join(bin, file));
      resources[prefix + file] = "licenses/cua-driver/" + file;
    }
    return { bundle: { externalBin: names.map(name => prefix + name), resources } };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function addCuaConfig(args) {
  const end = args.indexOf("--");
  const opts = args.slice(0, end === -1 ? args.length : end);
  if (!opts.some(arg => ["build", "bundle", "dev"].includes(arg)) ||
      opts.some(arg => ["-h", "--help", "-V", "--version"].includes(arg))) return;
  const index = opts.findIndex(arg => arg === "--target" || arg === "-t");
  const target = (index >= 0 ? opts[index + 1] : opts.find(arg => arg.startsWith("--target="))?.slice(9))
    ?? execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1];
  if (!releases.has(target)) return;
  args.splice(opts.length, 0, "--config", JSON.stringify(prepareCua(target)));
}
