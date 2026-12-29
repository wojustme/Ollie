import assert from "node:assert/strict";
import test from "node:test";
import { needsLocalSigning, selectIdentity } from "./macos-signing.mjs";

const dev = "AB".repeat(20);
const local = "CD".repeat(20);
const name = "Apple Development: 测试 开发者 (EXAMPLE)";
const listing = `  1) ${dev} "${name}"
  2) ${local} "Ollie Local Signing"
     2 valid identities found`;

test("selects a unique local signing certificate by fingerprint", () => {
  const first = listing.split("\n")[0];
  assert.equal(selectIdentity(first), dev);
  assert.equal(selectIdentity(first + "\n" + first), dev);
  assert.equal(selectIdentity(listing.split("\n")[1]), local);
  assert.equal(selectIdentity(listing, name), dev);
  assert.equal(selectIdentity(listing, local.toLowerCase()), local);
});

test("does not guess among multiple identities or fall back to ad hoc", () => {
  assert.throws(() => selectIdentity(listing), /Multiple/);
  assert.throws(() => selectIdentity(listing.replace("Ollie Local Signing", name), name), /Multiple/);
  assert.throws(() => selectIdentity(listing, "missing"), /No matching/);
  assert.throws(() => selectIdentity("0 valid identities found"), /No matching/);
  const distribution = `  1) ${dev} "Developer ID Application: Example"`;
  assert.throws(() => selectIdentity(distribution), /No matching/);
  assert.equal(selectIdentity(distribution, dev), dev);
});

test("signs macOS build and bundle commands before packaging", () => {
  const localBuild = (...args) => needsLocalSigning(args, "darwin", {});
  assert.ok(localBuild("build"));
  assert.ok(localBuild("-vv", "build"));
  assert.ok(localBuild("--verbose", "bundle"));
  assert.ok(localBuild("bundle", "--bundles", "app,dmg"));
  assert.ok(localBuild("build", "--target=universal-apple-darwin"));
  assert.ok(localBuild("build", "-t", "x86_64-apple-darwin", "--features", "performance-bench"));
  assert.ok(localBuild("build", "--", "--no-sign"));
  assert.ok(!localBuild("build", "--target", "x86_64-pc-windows-msvc"));
  for (const option of ["--no-sign", "--no-bundle", "--help", "-h"]) {
    assert.ok(!localBuild("build", option));
  }
  assert.ok(!localBuild("dev"));
});

test("preserves explicit Apple signing and other platforms without reading the keychain", () => {
  for (const env of [{ APPLE_SIGNING_IDENTITY: "-" }, { APPLE_SIGNING_IDENTITY: dev }, { APPLE_CERTIFICATE: "fixture" }]) {
    assert.equal(needsLocalSigning(["build"], "darwin", env), false);
  }
  for (const platform of ["win32", "linux"]) {
    assert.equal(needsLocalSigning(["build"], platform, {}), false);
  }
});
