import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { projectText } from "./usage-export.mjs";

NodeTest.test("exports usage and launch provenance by native session ID", () => {
  const codex = [
    {
      type: "session_meta",
      payload: { id: "codex-session", originator: "codex_exec", cwd: "private" },
    },
    {
      type: "turn_context",
      payload: { model: "gpt-6.2-sol", effort: "high", service_tier: "fast" },
    },
    {
      type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: 12 } } },
    },
    { type: "response_item", payload: { content: ["private"] } },
  ];
  const records = projectText("codex", codex.map((row) => JSON.stringify(row)).join("\n"), {
    "codex-session": { launcher: "runner16", taskId: "agenda-task:0123" },
  })
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  NodeAssert.equal(records.length, 3);
  NodeAssert.deepEqual(records[1].provenance, {
    sessionId: "codex-session",
    launcher: "runner16",
    taskId: "agenda-task:0123",
    modelSettings: { model: "gpt-6.2-sol", effort: "high", serviceTier: "fast" },
  });
  NodeAssert.equal(records[0].payload.cwd, undefined);
  NodeAssert.deepEqual(records[2].provenance, records[1].provenance);
  NodeAssert.equal(records[2].payload.info.last_token_usage.input_tokens, 12);

  const claude = JSON.stringify({
    type: "assistant",
    sessionId: "claude-session",
    launcher: "",
    message: { model: "claude-fable-5", content: ["private"], usage: { output_tokens: 2 } },
  });
  const row = JSON.parse(projectText("claude", claude));
  NodeAssert.deepEqual(row.provenance, {
    sessionId: "claude-session",
    launcher: "unknown",
    taskId: "unknown",
    modelSettings: { model: "claude-fable-5", effort: "unknown", serviceTier: "unknown" },
  });
  NodeAssert.equal(row.message.content, undefined);
});
