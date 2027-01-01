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
    id: "docs-2", name: "Project docs", command: "npx", enabled: true, transport: "stdio",
    args: ["-y", "project docs", "site assets", "more files"],
    env: { MODE: "local", PATTERN: "a=b", OPTIONAL: "" },
  });
  const multiline = parseMcpServerDraft({ ...draft, args: "--root\r\nproject docs" }, []);
  assert.deepEqual(multiline.args, ["--root", "project docs"]);
});

test("MCP edits preserve disabled state and untouched args/env, even for ID new", () => {
  const original = {
    id: "new", name: "Old", command: "tool", enabled: false, transport: "stdio",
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
    ["id", "ollie_prototype", "mcpValidationIdReserved"],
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

test("MCP keychain-backed env secrets preserve on rename, replace on input, and clear explicitly", () => {
  const original = {
    id: "github",
    name: "GitHub",
    command: "npx",
    transport: "stdio",
    args: ["-y", "server-github"],
    env: {},
    envKeys: ["GITHUB_TOKEN", "LOG_LEVEL"],
    envSecretId: "secret-uuid-1",
    enabled: true,
  };
  const fields = mcpServerDraft(original);
  assert.equal(fields.env, "");
  assert.equal(fields.clearEnv, false);

  const renamed = parseMcpServerDraft({ ...fields, id: "github_work" }, [original], original);
  assert.deepEqual(renamed, {
    id: "github_work",
    name: "GitHub",
    command: "npx",
    transport: "stdio",
    args: ["-y", "server-github"],
    env: {},
    envKeys: ["GITHUB_TOKEN", "LOG_LEVEL"],
    envSecretId: "secret-uuid-1",
    enabled: true,
  });

  const replaced = parseMcpServerDraft({ ...fields, env: "NEW_TOKEN=abc" }, [original], original);
  assert.deepEqual(replaced, {
    id: "github",
    name: "GitHub",
    command: "npx",
    transport: "stdio",
    args: ["-y", "server-github"],
    env: { NEW_TOKEN: "abc" },
    envKeys: ["NEW_TOKEN"],
    envReplace: true,
    enabled: true,
  });

  const cleared = parseMcpServerDraft({ ...fields, clearEnv: true }, [original], original);
  assert.deepEqual(cleared, {
    id: "github",
    name: "GitHub",
    command: "npx",
    transport: "stdio",
    args: ["-y", "server-github"],
    env: {},
    envKeys: [],
    envSecretId: null,
    envReplace: true,
    enabled: true,
  });
});

test("MCP Streamable HTTP validates URLs and preserves auth headers", () => {
  const created = parseMcpServerDraft(
    {
      id: "remote-docs",
      name: "Remote Docs",
      transport: "streamable-http",
      command: "",
      url: "https://mcp.example.com/v1",
      args: "",
      env: "Authorization=Bearer tok_123",
    },
    []
  );
  assert.deepEqual(created, {
    id: "remote-docs",
    name: "Remote Docs",
    transport: "streamable-http",
    command: "",
    url: "https://mcp.example.com/v1",
    args: [],
    env: { Authorization: "Bearer tok_123" },
    enabled: true,
  });

  const localOk = parseMcpServerDraft(
    {
      id: "local-http",
      name: "Local HTTP",
      transport: "streamable-http",
      command: "",
      url: "http://127.0.0.1:8080/mcp",
      args: "",
      env: "",
    },
    []
  );
  assert.equal(localOk.url, "http://127.0.0.1:8080/mcp");

  const badHttp = parseMcpServerDraft(
    {
      id: "insecure",
      name: "Insecure",
      transport: "streamable-http",
      command: "",
      url: "http://example.com/mcp",
      args: "",
      env: "",
    },
    []
  );
  assert.equal(badHttp.field, "url");
  assert.equal(badHttp.error, "mcpValidationUrlInvalid");
});
