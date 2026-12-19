import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  listLocalDirectories,
  OllieDaemon,
  OllieHttpServer,
  resolveDirectoryPath,
  type FsDirectoryListing,
} from "../src/index.ts";

test("GET /api/fs/directories lists subdirectories, git markers, hidden toggle, errors, and auth", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-fs-dir-"));
  const homeDir = join(workDir, "ollie-home");
  const browseRoot = join(workDir, "browse");

  await mkdir(homeDir, { recursive: true });
  await mkdir(join(browseRoot, "Beta", "nested"), { recursive: true });
  await mkdir(join(browseRoot, "alpha", ".git"), { recursive: true });
  await mkdir(join(browseRoot, "gamma"), { recursive: true });
  await mkdir(join(browseRoot, ".hidden-dir"), { recursive: true });
  await writeFile(join(browseRoot, "gamma", ".git"), "gitdir: /tmp/mock\n", "utf8");
  await writeFile(join(browseRoot, "plain-file.txt"), "not a directory\n", "utf8");

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: ":memory:",
    homeDir,
  });
  const authToken = "fs-picker-secret";
  const server = new OllieHttpServer(daemon, {
    host: "127.0.0.1",
    port: 0,
    authToken,
  });

  try {
    const bound = await server.listen();

    // 1. Auth enforcement when authToken is configured
    const unauthRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent(browseRoot)}`,
    );
    assert.equal(unauthRes.status, 401);

    // 2. Default path resolves to os.homedir()
    const defaultRes = await fetch(`${bound.httpBaseUrl}/api/fs/directories?token=${authToken}`);
    assert.equal(defaultRes.status, 200);
    const defaultBody = (await defaultRes.json()) as FsDirectoryListing;
    const expectedHome = resolve(homedir());
    assert.equal(defaultBody.currentPath, expectedHome);
    assert.equal(defaultBody.homePath, expectedHome);
    assert.ok(defaultBody.shortcuts.some((s) => s.label === "Home" && s.path === expectedHome));

    // 3. Listing custom directory (default hides dotfiles, excludes files, sorts case-insensitively)
    const listRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent(browseRoot)}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as FsDirectoryListing;
    assert.equal(listBody.currentPath, resolve(browseRoot));
    assert.equal(listBody.parentPath, dirname(resolve(browseRoot)));
    assert.deepEqual(
      listBody.entries.map((e) => e.name),
      ["alpha", "Beta", "gamma"],
    );

    const alpha = listBody.entries.find((e) => e.name === "alpha");
    const beta = listBody.entries.find((e) => e.name === "Beta");
    const gamma = listBody.entries.find((e) => e.name === "gamma");
    assert.equal(alpha?.isGitRepo, true);
    assert.equal(beta?.isGitRepo, false);
    assert.equal(gamma?.isGitRepo, true);

    // 4. showHidden=1 includes dot-directories
    const hiddenRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent(browseRoot)}&showHidden=1`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(hiddenRes.status, 200);
    const hiddenBody = (await hiddenRes.json()) as FsDirectoryListing;
    assert.ok(hiddenBody.entries.some((e) => e.name === ".hidden-dir"));

    // 5. Tilde prefix resolves to os.homedir()
    const tildeRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent("~")}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(tildeRes.status, 200);
    const tildeBody = (await tildeRes.json()) as FsDirectoryListing;
    assert.equal(tildeBody.currentPath, expectedHome);

    // 6. Filesystem root has parentPath: null
    const rootRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent("/")}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(rootRes.status, 200);
    const rootBody = (await rootRes.json()) as FsDirectoryListing;
    assert.equal(rootBody.parentPath, null);

    // 7. 400 for missing path
    const missingRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent(join(browseRoot, "does-not-exist"))}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(missingRes.status, 400);
    const missingBody = (await missingRes.json()) as { error: string };
    assert.match(missingBody.error, /does not exist/i);

    // 8. 400 for non-directory file path
    const fileRes = await fetch(
      `${bound.httpBaseUrl}/api/fs/directories?path=${encodeURIComponent(join(browseRoot, "plain-file.txt"))}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    assert.equal(fileRes.status, 400);
    const fileBody = (await fileRes.json()) as { error: string };
    assert.match(fileBody.error, /not a directory/i);
  } finally {
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("listLocalDirectories builds shortcuts for existing common directories and expands ~", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "ollie-fake-home-"));
  try {
    await mkdir(join(fakeHome, "Desktop"), { recursive: true });
    await mkdir(join(fakeHome, "codes", "my-app"), { recursive: true });
    await mkdir(join(fakeHome, "Projects"), { recursive: true });

    assert.equal(resolveDirectoryPath("~", fakeHome), fakeHome);
    assert.equal(resolveDirectoryPath("~/codes/my-app", fakeHome), join(fakeHome, "codes", "my-app"));

    const listing = await listLocalDirectories({ path: "~/codes", homeDir: fakeHome });
    assert.equal(listing.currentPath, join(fakeHome, "codes"));
    assert.equal(listing.parentPath, fakeHome);
    assert.equal(listing.homePath, fakeHome);
    assert.deepEqual(
      listing.shortcuts.map((s) => s.label),
      ["Home", "Desktop", "codes", "Projects"],
    );
    assert.deepEqual(
      listing.entries.map((e) => e.name),
      ["my-app"],
    );
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});
