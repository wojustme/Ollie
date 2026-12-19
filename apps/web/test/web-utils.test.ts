import assert from "node:assert/strict";
import test from "node:test";
import {
  computeApprovalCountdown,
  formatApprovalDocumentTitle,
  formatRiskDetailPreview,
} from "../src/workbench/approvalUtils.ts";
import {
  buildDiffLineQuote,
  buildSplitDiffRows,
  formatDiffStatusShort,
  parseUnifiedPatch,
  tokenizeCodeLine,
} from "../src/workbench/diffUtils.ts";
import {
  buildResumeInTuiCommand,
  parseStartupLocationParams,
  resolveStartupAuthAndThread,
  SESSION_TOKEN_STORAGE_KEY,
} from "../src/workbench/urlAuth.ts";

test("urlAuth parses #token and #thread, persists token in sessionStorage, and scrubs token from URL", () => {
  const parsed = parseStartupLocationParams({
    pathname: "/",
    search: "",
    hash: "#token=secret_123&thread=th_abc",
  });
  assert.equal(parsed.tokenFromUrl, "secret_123");
  assert.equal(parsed.threadId, "th_abc");
  assert.equal(parsed.hadTokenInUrl, true);
  assert.equal(parsed.scrubbedUrl, "/#thread=th_abc");

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
  };

  const first = resolveStartupAuthAndThread(
    { pathname: "/", search: "", hash: "#token=tok_xyz&thread=th_7" },
    storage,
  );
  assert.equal(first.token, "tok_xyz");
  assert.equal(first.deepLinkThreadId, "th_7");
  assert.equal(first.shouldReplaceUrl, true);
  assert.equal(mem.get(SESSION_TOKEN_STORAGE_KEY), "tok_xyz");

  // Reloading scrubbed URL recovers token from sessionStorage
  const reload = resolveStartupAuthAndThread(
    { pathname: "/", search: "", hash: "#thread=th_7" },
    storage,
  );
  assert.equal(reload.token, "tok_xyz");
  assert.equal(reload.shouldReplaceUrl, false);
  assert.equal(buildResumeInTuiCommand("th_7"), "ollie --thread th_7");
});

test("diffUtils parses unified patches, aligns split rows, highlights tokens, and quotes diff lines", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    " const x = 1;",
    "-const msg = 'old';",
    "+const msg = 'new';",
    " export { x, msg };",
  ].join("\n");

  const parsed = parseUnifiedPatch(patch);
  assert.equal(parsed.filter((l) => l.type === "add").length, 1);
  assert.equal(parsed.filter((l) => l.type === "del").length, 1);
  assert.equal(parsed.find((l) => l.type === "add")?.newLine, 2);

  const split = buildSplitDiffRows(parsed);
  const changedPair = split.find(
    (r) => r.kind === "pair" && r.left.type === "del" && r.right.type === "add",
  );
  assert.ok(changedPair && changedPair.kind === "pair");
  assert.equal(changedPair.left.content, "const msg = 'old';");
  assert.equal(changedPair.right.content, "const msg = 'new';");

  const tokens = tokenizeCodeLine("export const count = 42; // ok");
  assert.ok(tokens.some((t) => t.kind === "keyword" && t.text === "export"));
  assert.ok(tokens.some((t) => t.kind === "number" && t.text === "42"));
  assert.ok(tokens.some((t) => t.kind === "comment"));

  assert.match(buildDiffLineQuote("src/a.ts", 2, "const msg = 'new';"), /Regarding `src\/a\.ts:2`:/);
  assert.equal(formatDiffStatusShort("modified"), "M");
});

test("approvalUtils computes countdown, urgent threshold, risk detail preview, and browser title", () => {
  const createdAt = "2026-12-20T01:00:00Z";
  const expiresAt = "2026-12-20T01:05:00Z";
  const mid = computeApprovalCountdown(expiresAt, createdAt, Date.parse("2026-12-20T01:02:30Z"));
  assert.ok(mid);
  assert.equal(mid.expired, false);
  assert.equal(mid.urgent, false);
  assert.equal(Math.round(mid.percent), 50);

  const urgent = computeApprovalCountdown(expiresAt, createdAt, Date.parse("2026-12-20T01:04:45Z"));
  assert.equal(urgent?.urgent, true);

  const preview = formatRiskDetailPreview({ command: "pnpm test", cwd: "/repo" });
  assert.equal(preview.commandPreview, "pnpm test");
  assert.match(preview.jsonText ?? "", /"cwd": "\/repo"/);

  assert.equal(formatApprovalDocumentTitle(2), "(2) Approval Required · Ollie");
  assert.equal(formatApprovalDocumentTitle(0), "Ollie");
});
