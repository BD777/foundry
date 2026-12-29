// Checks on the installed Claude Code what turn choices rely on (DEV-430):
// a running turn's next request has the new model and effort, together with
// the message that brought them, and the new model's context window is in
// force at once. Offline and model-free: the endpoint is a stand-in on this
// machine. Skipped when the device has no Claude Code of Foundry's.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function installedClaude() {
  // The test launcher points FOUNDRY_TOOLS_ROOT at scratch; the device's
  // runtime stays where the worker installed it, read-only here.
  try {
    const { executable } = JSON.parse(
      readFileSync(
        join(homedir(), ".foundry-tools/agent-runtimes/claude/current.json"),
        "utf8",
      ),
    );
    return existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
}

const claude = installedClaude();

/** An Anthropic endpoint whose model first runs a command, then answers. */
async function endpoint(t) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => (body += data));
    request.on("end", () => {
      if (!/^\/v1\/messages(\?|$)/.test(request.url)) {
        response.writeHead(404, { "content-type": "application/json" });
        return response.end("{}");
      }
      const { model, stream, tools, messages, output_config } =
        JSON.parse(body);
      const said = JSON.stringify(messages);
      const message = {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 1 },
      };
      if (!stream) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify(message));
      }
      if (tools?.length)
        requests.push({
          model,
          effort: output_config?.effort,
          switched: said.includes("SWITCHED"),
        });
      const runs = tools?.length && !said.includes("tool_result");
      const [block, delta] = runs
        ? [
            { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
            {
              type: "input_json_delta",
              partial_json: JSON.stringify({
                command: "sleep 2",
                description: "Wait",
              }),
            },
          ]
        : [
            { type: "text", text: "" },
            { type: "text_delta", text: "ok" },
          ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "message_start", message: { ...message, content: [] } },
        { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_delta", index: 0, delta },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: runs ? "tool_use" : "end_turn" },
          usage: { output_tokens: 2 },
        },
        { type: "message_stop" },
      ])
        response.write(
          `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      response.end();
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

test(
  "the installed Claude Code takes a running turn's new model, effort and window",
  { skip: claude ? false : "no Claude Code installed on this device" },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-choices-")));
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.FOUNDRY_CLAUDE_BIN = claude;
    const { closeAllActiveRuntimes } =
      await import("../dist/session/runner/active-runtimes.js");
    const { runClaudeWorkspaceSession } =
      await import("../dist/session/runner/claude-turn.js");
    const { steerActiveSessionOnce } =
      await import("../dist/session/session-control.js");
    const { activeClaudeRuntimes } =
      await import("../dist/session/session-state.js");
    t.after(async () => {
      closeAllActiveRuntimes();
      await new Promise((resolve) => setTimeout(resolve, 500));
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { requests, url } = await endpoint(t);
    const cwd = join(root, "workspace");
    mkdirSync(cwd);
    const id = `sess_${randomUUID()}`;
    const events = [];
    let nativeSessionId;
    const turn = (prompt, choices) =>
      runClaudeWorkspaceSession(
        cwd,
        {
          id,
          threadId: id,
          workspaceId: "ws",
          agentId: "agent",
          deviceId: "dev",
          provider: "claude",
          source: "chat",
          status: "running",
          title: "t",
          prompt,
          createdLabel: "now",
          updatedLabel: "running",
          nativeSessionId,
          ...choices,
          input: { id: randomUUID(), prompt },
        },
        {
          id: "relay",
          runtime: "claude",
          label: "Relay",
          connectionType: "anthropic_compatible",
          baseUrl: url,
          apiKey: "stand-in-credential",
          contextWindows: { "model-big": 1_000_000, "model-small": 128_000 },
        },
        async (label, detail) => events.push([label, detail]),
        async () => {},
        (reported) => (nativeSessionId = reported || nativeSessionId),
      );
    const window = async () => {
      const [runtime] = [...activeClaudeRuntimes.values()];
      const usage = await runtime.query.getContextUsage({ detail: "summary" });
      return [usage.model, usage.maxTokens];
    };

    const first = turn("go", { model: "model-big", claudeEffort: "high" });
    for (let waited = 0; requests.length === 0; waited += 50) {
      if (waited > 30_000) throw new Error("Claude Code sent no request");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await window(), ["model-big", 1_000_000]);
    const chosen = { model: "model-small", claudeEffort: "low" };
    await steerActiveSessionOnce(id, randomUUID(), "SWITCHED", [], undefined, {
      choices: chosen,
    });
    assert.deepEqual(await window(), ["model-small", 128_000]);
    await first;
    assert.deepEqual(requests, [
      { model: "model-big", effort: "high", switched: false },
      { model: "model-small", effort: "low", switched: true },
    ]);

    await turn("again", chosen);
    assert.ok(
      events.some(([label]) => label === "Reused active Claude Agent SDK"),
    );
    assert.deepEqual(await window(), ["model-small", 128_000]);
    assert.deepEqual(
      events.filter(([label]) => label === "Notice"),
      [],
    );
  },
);
