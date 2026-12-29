// What Claude Code 2.1.358 and Codex 0.180 report beyond answers and tool
// calls, as the chat shows it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexAppServerThread } from "../dist/session/runner/codex-app-server.js";
import {
  claudeProcessEvent,
  sdkProcessEvent,
} from "../dist/session/runner/sdk-messages.js";

test("a model the safeguards switched to is named, and for how long", () => {
  const fallback = {
    type: "system",
    subtype: "model_refusal_fallback",
    trigger: "refusal",
    direction: "retry",
    original_model: "claude-opus-5-5",
    fallback_model: "claude-opus-5",
    content: "Switched",
  };
  const session = claudeProcessEvent({
    ...fallback,
    scope: "session",
    api_refusal_explanation: "Flagged as cryptanalysis.",
  });
  assert.equal(session.label, "Notice");
  assert.equal(session.level, "warning");
  assert.match(session.detail, /claude-opus-5-5 declined this request/);
  assert.match(session.detail, /continues this chat on claude-opus-5\./);
  assert.match(session.detail, /Flagged as cryptanalysis\.$/);
  const local = claudeProcessEvent({ ...fallback, scope: "local" });
  assert.match(local.detail, /This chat stays on its model\.$/);
});

test("tool progress says what runs; a slow hook does not read as a tool", () => {
  const progress = {
    type: "tool_progress",
    tool_use_id: "toolu_1",
    tool_name: "Bash",
    parent_tool_use_id: null,
    elapsed_time_seconds: 31.4,
  };
  assert.deepEqual(claudeProcessEvent(progress), {
    label: "Using tool",
    detail: "Bash · 31s",
  });
  assert.equal(
    claudeProcessEvent({ ...progress, description: "Run the tests" }).detail,
    "Bash · Run the tests · 31s",
  );
  // Repeats of one hook are the same step.
  const hook = { ...progress, tool_use_id: "hook-1", tool_name: "Stop" };
  assert.deepEqual(claudeProcessEvent(hook), {
    label: "Running hook",
    detail: "Stop",
  });
});

const item = (type, value) =>
  sdkProcessEvent({ type, item: { id: "i1", ...value } });

test("a Codex sleep and a generated image read as steps, not as raw JSON", () => {
  const sleep = { type: "sleep", durationMs: 12 * 60 * 60_000 };
  const sleeping = item("item.started", sleep);
  assert.equal(sleeping.label, "Sleeping");
  assert.equal(sleeping.detail, "12 h");
  assert.equal(sleeping.message.kind, "tool");
  assert.equal(sleeping.message.status, "running");
  assert.equal(item("item.completed", sleep).label, "Slept");

  const image = item("item.completed", {
    type: "imageGeneration",
    status: "completed",
    savedPath: "/work/images/cat.png",
    revisedPrompt: "a cat",
    failure: null,
  });
  assert.equal(image.label, "Generated image");
  assert.equal(image.detail, "/work/images/cat.png\n\na cat");
  assert.equal(image.message.status, "completed");
  const refused = item("item.completed", {
    type: "imageGeneration",
    status: "failed",
    failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: null },
  });
  assert.equal(refused.level, "error");
  assert.equal(refused.message.status, "failed");
  assert.match(refused.detail, /limit of this account is used up/);
});

/** A Codex whose one turn reviews commands, calls a slow MCP tool and draws. */
const server = String.raw`#!${process.execPath}
const fs = require("node:fs");
const send = (x) => process.stdout.write(JSON.stringify(x) + "\n");
const notify = (method, params) => send({ method, params: { threadId: "native", turnId: "turn-1", ...params } });
const review = (reviewId, method, value) =>
  notify("item/autoApprovalReview/" + method, {
    reviewId, startedAtMs: 1, targetItemId: null,
    action: { type: "command", source: "shell", command: "rm -rf build", cwd: "/work" },
    review: { riskLevel: null, userAuthorization: null, rationale: null, ...value },
  });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line);
  if (!r.id) return;
  const reply = (result) => send({ id: r.id, result });
  if (r.method === "thread/start") {
    fs.writeFileSync(process.env.PARAMS, JSON.stringify(r.params));
    return reply({ thread: { id: "native" } });
  }
  if (r.method !== "turn/start") return reply({});
  notify("turn/started", { turn: { id: "turn-1" } });
  reply({ turn: { id: "turn-1" } });
  review("r1", "started", { status: "inProgress" });
  review("r1", "completed", { status: "approved", riskLevel: "low", rationale: "Only build output." });
  review("r2", "started", { status: "inProgress" });
  review("r2", "completed", { status: "denied", riskLevel: "high" });
  review("r3", "completed", { status: "timedOut" });
  const mcp = { id: "m1", type: "mcpToolCall", server: "data", tool: "import", status: "inProgress", arguments: {}, result: null, error: null };
  notify("item/started", { item: mcp });
  for (let row = 1; row <= 50; row++) notify("item/mcpToolCall/progress", { itemId: "m1", message: "row " + row });
  notify("item/completed", { item: { ...mcp, status: "completed" } });
  notify("item/completed", { item: { id: "img", type: "imageGeneration", status: "completed", savedPath: "/work/a.png", revisedPrompt: null, failure: null, generationId: null, result: "QUJD" } });
  notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
});
`;

async function turn(t, options) {
  const root = mkdtempSync(join(tmpdir(), "foundry-codex-events-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "codex");
  const params = join(root, "params.json");
  writeFileSync(bin, server, { mode: 0o700 });
  const thread = new CodexAppServerThread(
    bin,
    { ...process.env, PARAMS: params, FOUNDRY_SESSION_ID: "" },
    {},
    {
      workingDirectory: root,
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      ...options,
    },
  );
  const { events } = await thread.runStreamed("start");
  const seen = [];
  for await (const event of events) seen.push(event);
  return { seen, params: JSON.parse(readFileSync(params, "utf8")) };
}

test("Codex is told who reviews approvals, and its reviews show with their outcome", async (t) => {
  const { seen, params } = await turn(t, { approvalsReviewer: "auto_review" });
  assert.equal(params.approvalsReviewer, "auto_review");
  assert.equal(params.approvalPolicy, "on-request");
  const reviews = seen
    .filter((event) => event.item?.type === "approvalReview")
    .map((event) => {
      const shown = sdkProcessEvent(event);
      return [shown.message.id, shown.label, shown.level, shown.detail];
    });
  const r = (n) => `approval_review_r${n}`;
  const running = ["Automatic review in progress", "info", "rm -rf build"];
  assert.deepEqual(reviews, [
    [r(1), ...running],
    [
      r(1),
      "Approved by automatic review",
      "info",
      "rm -rf build\n\nOnly build output.\n\nRisk: low",
    ],
    [r(2), ...running],
    [
      r(2),
      "Denied by automatic review",
      "warning",
      "rm -rf build\n\nRisk: high",
    ],
    [
      r(3),
      "Automatic review ended without a decision",
      "warning",
      "rm -rf build",
    ],
  ]);
});

test("no reviewer is named where Codex never asks", async (t) => {
  const { params } = await turn(t, { approvalPolicy: "never" });
  assert.equal("approvalsReviewer" in params, false);
});

test("a long MCP call shows its progress, at most once a second, and an image carries no data", async (t) => {
  const { seen } = await turn(t, {});
  const calls = seen
    .filter((event) => event.item?.type === "mcp_tool_call")
    .map((event) => [event.type, sdkProcessEvent(event).detail]);
  assert.deepEqual(calls, [
    ["item.started", "data.import"],
    ["item.updated", "data.import · row 1"],
    ["item.completed", "data.import"],
  ]);
  const image = seen.find((event) => event.item?.type === "imageGeneration");
  assert.equal(image.item.result, undefined);
  assert.equal(image.item.savedPath, "/work/a.png");
});
