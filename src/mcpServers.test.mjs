import assert from "node:assert/strict";
import test from "node:test";
import { mcpServerDraft, parseMcpServerDraft } from "./utils/mcpServers.ts";

const draft = {
  id: " docs-2 ",
  name: " Project docs ",
  command: " npx ",
  args: String.raw`-y "project docs" 'site assets' more\ files`,
  env: "MODE=local\n\nPATTERN=a=b\r\nOPTIONAL=",
};

test("MCP creation parses quoted arguments and multiline environment variables", () => {
  assert.deepEqual(parseMcpServerDraft(draft, []), {
    id: "docs-2", name: "Project docs", command: "npx", enabled: true,
    args: ["-y", "project docs", "site assets", "more files"],
    env: { MODE: "local", PATTERN: "a=b", OPTIONAL: "" },
  });
  const multiline = parseMcpServerDraft({ ...draft, args: "--root\r\nproject docs" }, []);
  assert.deepEqual(multiline.args, ["--root", "project docs"]);
});

test("MCP edits preserve disabled state and untouched args/env, even for ID new", () => {
  const original = {
    id: "new", name: "Old", command: "tool", enabled: false,
    args: [String.raw`C:\Project Files\docs`],
    env: { PATTERN: " spaces  " },
  };
  const fields = mcpServerDraft(original);
  assert.deepEqual(parseMcpServerDraft(fields, [original], original), original);
  const edited = parseMcpServerDraft({ ...fields, id: "renamed" }, [original], original);
  assert.deepEqual(edited, { ...original, id: "renamed" });
  assert.deepEqual(parseMcpServerDraft(fields, []).args, original.args);
});

test("MCP validation rejects missing fields, reserved IDs and duplicate renames", () => {
  const original = parseMcpServerDraft(draft, []);
  const other = { ...original, id: "other" };
  for (const [field, value, error] of [
    ["id", " ", "mcpValidationIdRequired"],
    ["id", "bad id", "mcpValidationIdFormat"],
    ["id", "OLLIE_BROWSER", "mcpValidationIdReserved"],
    ["id", "ollie_computer", "mcpValidationIdReserved"],
    ["id", "Other", "mcpValidationIdDuplicate"],
    ["name", "", "mcpValidationNameRequired"],
    ["command", " ", "mcpValidationCommandRequired"],
  ]) {
    const result = parseMcpServerDraft({ ...draft, [field]: value }, [original, other], original);
    assert.equal(result.error, error);
    assert.equal(result.field, field);
  }
});

test("MCP environment errors identify a line without displaying its contents", () => {
  const result = parseMcpServerDraft({ ...draft, env: "A=b\n\nBAD KEY=secret" }, []);
  assert.deepEqual(result, {
    field: "env", error: "mcpValidationEnvLine", vars: { line: 3 },
  });
});
