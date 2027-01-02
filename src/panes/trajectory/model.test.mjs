import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTrajectoryViewModel,
  exportTrajectoryJson,
  exportTrajectoryMarkdown,
  filterTrajectoryRows,
  parseModelRequestMessages,
  sanitizeTrajectoryText,
  splitToolCallDisplay,
} from "./model.ts";

test("parseModelRequestMessages extracts instructions, tool turns, and image placeholders cleanly", () => {
  const sample = JSON.stringify({
    model: "gpt-6.3-astra",
    instructions: "You are Ollie.",
    input: [
      { role: "user", content: "打开飞书" },
      { type: "function_call", name: "computer_open_app", arguments: '{"app":"Feishu"}' },
      { type: "function_call_output", output: "completed window=10686" },
      { role: "user", content: [{ type: "input_image", image_url: "[image/png omitted · ~120 KiB]" }] },
    ],
  });
  const msgs = parseModelRequestMessages(sample);
  assert.equal(msgs.length, 5);
  assert.equal(msgs[0].role, "instructions");
  assert.equal(msgs[2].role, "tool_call");
  assert.ok(msgs[2].content.includes("computer_open_app"));
  assert.equal(msgs[4].isImage, true);
});

test("splitToolCallDisplay deduplicates redundant leading tool names cleanly", () => {
  assert.deepEqual(splitToolCallDisplay("computer_click", "computer_click"), {
    toolName: "computer_click",
    toolArgs: "",
    primaryText: "computer_click",
  });
  assert.deepEqual(
    splitToolCallDisplay("computer_open_app", "computer_open_app Lark"),
    {
      toolName: "computer_open_app",
      toolArgs: "Lark",
      primaryText: "computer_open_app Lark",
    }
  );
  assert.deepEqual(
    splitToolCallDisplay("skill", '{"name": "computer-use"}'),
    {
      toolName: "skill",
      toolArgs: '{"name": "computer-use"}',
      primaryText: 'skill {"name": "computer-use"}',
    }
  );
});

test("buildTrajectoryViewModel merges persisted turns and live running steps with parent/sub-tool counts", () => {
  const persisted = {
    threadId: "thr_1",
    summary: {
      activeDurationMs: 4000,
      turnCount: 1,
      callCount: 1,
      subCallCount: 1,
      modelSteps: 2,
      errorCount: 1,
      totalInputTokens: 120,
      totalOutputTokens: 45,
      totalCacheReadTokens: 30,
    },
    turns: [
      {
        turnId: "turn_1",
        seq: 1,
        agentId: "dsh",
        modelId: "deepseek-flash",
        reasoningEffort: "high",
        executionMode: "auto",
        status: "completed",
        errorMessage: null,
        prompt: "打开飞书",
        attachments: [],
        steeringNotes: [],
        toolCalls: [
          {
            callId: "p1",
            name: "cua_run_code",
            kind: "mcp",
            inputSummary: "Check Lark",
            outputPreview: "ok",
            status: "completed",
            startedAt: "2026-12-31T00:00:01Z",
            completedAt: "2026-12-31T00:00:03Z",
          },
          {
            parentCallId: "p1",
            callId: "c1",
            name: "cua",
            kind: "mcp",
            inputSummary: '{"method":"getApp"}',
            outputPreview: "Error: timed out",
            status: "failed",
            startedAt: "2026-12-31T00:00:01Z",
            completedAt: "2026-12-31T00:00:02Z",
          },
        ],
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cacheReadTokens: 30,
          cacheWriteTokens: 0,
          totalCostUsd: null,
        },
        contextMode: "native_resume",
        hasSnapshot: true,
        startedAt: "2026-12-31T00:00:00Z",
        completedAt: "2026-12-31T00:00:04Z",
        steps: [
          {
            kind: "system",
            id: "s1",
            event: "initial_prompt",
            summary: "初始系统提示词",
            detail: "System instructions for /Users/alice/secret",
            timestamp: "2026-12-31T00:00:00Z",
          },
          { kind: "user", id: "u1", timestamp: "2026-12-31T00:00:00Z" },
          {
            kind: "assistant",
            id: "a1",
            phase: "reasoning",
            text: "Let me inspect Lark.",
            startedAt: "2026-12-31T00:00:00Z",
            completedAt: "2026-12-31T00:00:01Z",
          },
          { kind: "tool", callId: "p1" },
          { kind: "tool", callId: "c1" },
          {
            kind: "assistant",
            id: "a2",
            phase: "text",
            text: "飞书已激活。",
            startedAt: "2026-12-31T00:00:03Z",
            completedAt: "2026-12-31T00:00:04Z",
          },
        ],
      },
    ],
  };

  const liveTurns = [
    {
      turnId: "turn_2",
      threadId: "thr_1",
      seq: 2,
      agentId: "ollie",
      modelId: "deepseek",
      reasoningEffort: null,
      executionMode: "supervised",
      prompt: "再截个图",
      attachments: [],
      steeringNotes: [],
      assistantText: "",
      reasoningText: "Taking screenshot",
      toolCalls: [],
      planItems: [],
      status: "running",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: null,
      contextMode: "native_resume",
      startedAt: "2026-12-31T00:01:00Z",
      completedAt: null,
    },
  ];

  const vm = buildTrajectoryViewModel(persisted, liveTurns, {
    turn_2: [
      { kind: "user", id: "u2", timestamp: "2026-12-31T00:01:00Z" },
      {
        kind: "assistant",
        id: "r2",
        phase: "reasoning",
        text: "Taking screenshot",
        startedAt: "2026-12-31T00:01:00Z",
        completedAt: null,
      },
    ],
  });

  assert.equal(vm.summary.turnCount, 2);
  assert.equal(vm.summary.callCount, 1);
  assert.equal(vm.summary.subCallCount, 1);
  assert.equal(vm.summary.errorCount, 1);
  assert.equal(vm.runningStartedAt, "2026-12-31T00:01:00Z");

  const toolRow = vm.rows.find((r) => r.toolCall?.callId === "p1");
  const subRow = vm.rows.find((r) => r.toolCall?.callId === "c1");
  assert.equal(toolRow?.badge, "tool");
  assert.equal(subRow?.badge, "sub_tool");
  assert.equal(subRow?.isError, true);

  // Filter errors only
  const errOnly = filterTrajectoryRows(vm.rows, "", true);
  assert.equal(errOnly.isFiltered, true);
  assert.equal(errOnly.filteredRows.length, 1);
  assert.equal(errOnly.filteredRows[0].toolCall?.callId, "c1");
  assert.equal(errOnly.filteredRows[0].isFirstInTurn, true);

  // Sanitized export redacts home directories and secrets
  const redacted = sanitizeTrajectoryText(
    "Path /Users/bytedance/secret and C:\\Users\\Bob\\file Bearer eyJhbGciOiJIUzI1NiJ9.payload sk-1234567890abcdef1234"
  );
  assert.ok(!redacted.includes("bytedance"));
  assert.ok(!redacted.includes("Bob"));
  assert.ok(!redacted.includes("sk-1234567890"));
  assert.ok(redacted.includes("[REDACTED]"));

  const jsonOut = exportTrajectoryJson(vm, "Test /Users/alice/app");
  assert.ok(!jsonOut.includes("/Users/alice"));
  const mdOut = exportTrajectoryMarkdown(vm, "打开飞书", "zh-CN");
  assert.ok(mdOut.includes("## 第 1 轮"));
  assert.ok(mdOut.includes("**[子工具]**"));

  // CUA screenshot receipt keeps collapsed preview clean while flagging hasScreenshot
  const shotVm = buildTrajectoryViewModel(
    {
      threadId: "thr_shot",
      turns: [
        {
          turnId: "turn_s1",
          seq: 1,
          agentId: "ollie",
          modelId: "gpt-6.3-astra",
          reasoningEffort: null,
          executionMode: "auto",
          status: "completed",
          errorMessage: null,
          prompt: "截屏",
          attachments: [],
          steeringNotes: [],
          toolCalls: [
            {
              callId: "sc1",
              name: "computer_screenshot",
              kind: "other",
              inputSummary: "computer_screenshot",
              outputPreview:
                'completed window=11581 driver=cua focused=false unchangedStreak=2 screenshot="/Users/test/.ollie/computer/screenshots/shot-1700000000000-abcd1234.png"',
              status: "completed",
              startedAt: "2026-12-31T00:00:01Z",
              completedAt: "2026-12-31T00:00:02Z",
            },
          ],
          usage: null,
          contextMode: "native_resume",
          hasSnapshot: false,
          startedAt: "2026-12-31T00:00:00Z",
          completedAt: "2026-12-31T00:00:03Z",
          steps: [{ kind: "tool", callId: "sc1" }],
        },
      ],
    },
    [],
    {}
  );
  const shotRow = shotVm.rows.find((r) => r.toolCall?.callId === "sc1");
  assert.equal(shotRow?.hasScreenshot, true);
  assert.ok(shotRow?.secondaryText.includes("focused=false"));
  assert.ok(shotRow?.secondaryText.includes("unchangedStreak=2"));
  assert.ok(!shotRow?.secondaryText.includes("shot-1700000000000"));
  assert.ok(shotRow?.toolCall?.outputPreview.includes("shot-1700000000000-abcd1234.png"));

  // Trajectory search distinguishes ollie_tool_ built-ins, ollie_mcp_ external MCP, and native CLI tools
  const prefixVm = buildTrajectoryViewModel(
    {
      threadId: "thr_prefix",
      summary: {
        activeDurationMs: 1000,
        turnCount: 1,
        callCount: 3,
        subCallCount: 0,
        modelSteps: 0,
        errorCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheReadTokens: 0,
      },
      turns: [
        {
          turnId: "turn_p1",
          seq: 1,
          agentId: "ollie",
          modelId: "deepseek",
          reasoningEffort: null,
          executionMode: "auto",
          status: "completed",
          errorMessage: null,
          prompt: "test prefixes",
          attachments: [],
          steeringNotes: [],
          toolCalls: [
            {
              callId: "t_builtin",
              name: "ollie_tool_read_file",
              kind: "read",
              inputSummary: "src/App.tsx:1-20",
              outputPreview: "Lines 1–20",
              status: "completed",
              startedAt: "2026-12-31T00:00:01Z",
              completedAt: "2026-12-31T00:00:02Z",
            },
            {
              callId: "t_mcp",
              name: "ollie_mcp_call_tool",
              kind: "mcp",
              inputSummary: "github/list_issues",
              outputPreview: "Completed",
              status: "completed",
              startedAt: "2026-12-31T00:00:02Z",
              completedAt: "2026-12-31T00:00:03Z",
            },
            {
              callId: "t_cli",
              name: "commandExecution",
              kind: "shell",
              inputSummary: "ls -la",
              outputPreview: "ok",
              status: "completed",
              startedAt: "2026-12-31T00:00:03Z",
              completedAt: "2026-12-31T00:00:04Z",
            },
          ],
          usage: null,
          contextMode: "native_resume",
          hasSnapshot: false,
          startedAt: "2026-12-31T00:00:00Z",
          completedAt: "2026-12-31T00:00:04Z",
          steps: [
            { kind: "tool", callId: "t_builtin" },
            { kind: "tool", callId: "t_mcp" },
            { kind: "tool", callId: "t_cli" },
          ],
        },
      ],
    },
    [],
    {}
  );
  const builtinMatches = filterTrajectoryRows(prefixVm.rows, "ollie_tool", false).filteredRows;
  assert.deepEqual(builtinMatches.map((r) => r.toolName), ["ollie_tool_read_file"]);
  const mcpMatches = filterTrajectoryRows(prefixVm.rows, "ollie_mcp", false).filteredRows;
  assert.deepEqual(mcpMatches.map((r) => r.toolName), ["ollie_mcp_call_tool"]);
  assert.equal(mcpMatches[0].toolArgs, "github/list_issues");
  const cliRow = prefixVm.rows.find((r) => r.toolCall?.callId === "t_cli");
  assert.equal(cliRow?.toolName, "commandExecution");
});

test("buildTrajectoryViewModel caches completed step projections during running turns and skips matchedIds when unfiltered", () => {
  const sysStep = {
    kind: "system",
    id: "sys_1",
    event: "initial_prompt",
    summary: "System prompt",
    detail: "Details",
    timestamp: "2026-12-31T00:00:00Z",
  };
  const userStep = { kind: "user", id: "usr_1", timestamp: "2026-12-31T00:00:00Z" };
  const doneAssistant = {
    kind: "assistant",
    id: "ast_1",
    phase: "reasoning",
    text: "Finished thinking",
    startedAt: "2026-12-31T00:00:01Z",
    completedAt: "2026-12-31T00:00:02Z",
  };
  const doneToolCall = {
    callId: "call_1",
    name: "ollie_tool_read_file",
    kind: "read",
    inputSummary: "README.md",
    outputPreview: "ok",
    status: "completed",
    startedAt: "2026-12-31T00:00:02Z",
    completedAt: "2026-12-31T00:00:03Z",
  };
  const toolStep = { kind: "tool", callId: "call_1" };

  const baseLiveTurn = {
    turnId: "turn_live",
    threadId: "thr_1",
    seq: 1,
    agentId: "ollie",
    modelId: "deepseek",
    reasoningEffort: null,
    executionMode: "supervised",
    prompt: "hello",
    attachments: [],
    steeringNotes: [],
    assistantText: "delta 1",
    reasoningText: "Finished thinking",
    toolCalls: [doneToolCall],
    planItems: [],
    status: "running",
    errorMessage: null,
    preSnapshotRef: null,
    postSnapshotRef: null,
    footprint: null,
    usage: null,
    contextMode: "native_resume",
    startedAt: "2026-12-31T00:00:00Z",
    completedAt: null,
  };

  const vm1 = buildTrajectoryViewModel(null, [baseLiveTurn], {
    turn_live: [
      sysStep,
      userStep,
      doneAssistant,
      toolStep,
      {
        kind: "assistant",
        id: "ast_2",
        phase: "text",
        text: "delta 1",
        startedAt: "2026-12-31T00:00:03Z",
        completedAt: null,
      },
    ],
  });
  const vm2 = buildTrajectoryViewModel(null, [{ ...baseLiveTurn, assistantText: "delta 1 delta 2" }], {
    turn_live: [
      sysStep,
      userStep,
      doneAssistant,
      toolStep,
      {
        kind: "assistant",
        id: "ast_2",
        phase: "text",
        text: "delta 1 delta 2",
        startedAt: "2026-12-31T00:00:03Z",
        completedAt: null,
      },
    ],
  });

  // Completed step rows preserve exact object identity across streaming frames
  assert.equal(vm1.rows[0], vm2.rows[0]);
  assert.equal(vm1.rows[1], vm2.rows[1]);
  assert.equal(vm1.rows[2], vm2.rows[2]);
  assert.equal(vm1.rows[3], vm2.rows[3]);
  // Active streaming step updates normally
  assert.notEqual(vm1.rows[4], vm2.rows[4]);
  assert.equal(vm2.rows[4].detailText, "delta 1 delta 2");

  // Unfiltered mode skips allocating a populated matchedIds Set
  const unfiltered = filterTrajectoryRows(vm2.rows, "", false);
  assert.equal(unfiltered.isFiltered, false);
  assert.equal(unfiltered.matchedIds.size, 0);
  assert.equal(unfiltered.filteredRows, vm2.rows);
});
