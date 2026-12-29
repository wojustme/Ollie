import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function needsLocalSigning(args, platform, env) {
  if (platform !== "darwin" || env.APPLE_CERTIFICATE || env.APPLE_SIGNING_IDENTITY) return false;
  const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
  while (/^(-v+|--verbose)$/.test(options[0])) options.shift();
  const command = options.shift();
  if (command !== "build" && command !== "bundle") return false;
  if (options.some(arg => ["--no-bundle", "--no-sign", "--help", "-h", "--version", "-V"].includes(arg))) {
    return false;
  }
  for (const [index, option] of options.entries()) {
    if (option === "-t" || option === "--target") return !!options[index + 1]?.endsWith("-apple-darwin");
    if (option.startsWith("--target=") || option.startsWith("-t")) return option.endsWith("-apple-darwin");
  }
  return true;
}

// Use the certificate fingerprint, since codesign can fail on non-ASCII display names.
export function selectIdentity(listing, requested) {
  const identities = new Map();
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*\d+\)\s+([a-f\d]{40})\s+"(.+)"\s*$/i);
    if (match) identities.set(match[1].toUpperCase(), match[2]);
  }
  const candidates = [...identities].filter(([hash, name]) =>
    requested ? hash === requested.toUpperCase() || name === requested :
      name === "Ollie Local Signing" || name.startsWith("Apple Development:")
  );
  if (candidates.length !== 1) {
    throw new Error(
      (candidates.length ? "Multiple matching macOS code-signing identities." : "No matching macOS code-signing identity.") +
      " Run 'security find-identity -v -p codesigning' and set OLLIE_SIGNING_IDENTITY to a valid fingerprint."
    );
  }
  return candidates[0][0];
}

export function localIdentity(requested) {
  const listing = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  return selectIdentity(listing, requested);
}

// The installer also resolves its identity when reusing an existing bundle.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(localIdentity(process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
