#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const sessionId = "acp-native-1";
const bypass = process.argv.includes("--dangerously-skip-permissions");
appendFileSync("acp-permissions", bypass ? "bypass\n" : "review\n");
const geminiFlagIndex = process.argv.indexOf("--gemini-dir");
if (geminiFlagIndex >= 0 && process.argv[geminiFlagIndex + 1]) {
  const skillsJsonPath = `${process.argv[geminiFlagIndex + 1]}/config/skills.json`;
  if (existsSync(skillsJsonPath)) {
    appendFileSync(
      "acp-skills-json",
      JSON.stringify(JSON.parse(readFileSync(skillsJsonPath, "utf8"))) + "\n",
    );
  }
}
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => send({ id, result });
const update = (text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
// A message of the conversation's step n, as agy names it. A model's step is
// in the transcript as a PLANNER_RESPONSE; a failure's own message is not.
const say = (step, text, by = "model") => {
  if (by === "model") {
    const logs = join(
      process.argv[geminiFlagIndex + 1],
      "antigravity-cli",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
    );
    mkdirSync(logs, { recursive: true });
    appendFileSync(
      join(logs, "transcript.jsonl"),
      JSON.stringify({
        step_index: step,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: text,
      }) + "\n",
    );
  }
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId: `step-${step}`,
      },
    },
  });
};
const tool = (status) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate:
          status === "completed" ? "tool_call_update" : "tool_call",
        toolCallId: "steered_tool",
        title: "sleep 10",
        kind: "execute",
        status,
      },
    },
  });
let prompt;
let expectReady;
// Takes a prompt sent while a turn runs, as agy 1.6.5 does (DEV-431): the
// prompt before it is answered at once, and the new one when the turn ends.
let steered;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method) appendFileSync("acp-methods", method + "\n");
  if (method === "initialize") {
    assert.deepEqual(params.clientCapabilities, { elicitation: { form: {} } });
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: true },
        loadSession: true,
        sessionCapabilities: existsSync("load-only")
          ? {}
          : { resume: {}, ...(existsSync("no-fork") ? {} : { fork: {} }) },
      },
    });
  } else if (
    ["session/new", "session/resume", "session/load", "session/fork"].includes(
      method,
    )
  ) {
    if (method === "session/fork" && params.sessionId !== "acp-source") {
      send({
        id,
        error: {
          code: -32002,
          message: `Session not found: ${params.sessionId}`,
        },
      });
      continue;
    }
    assert.deepEqual(
      Object.keys(params).sort(),
      method === "session/new"
        ? ["cwd", "mcpServers"]
        : ["cwd", "mcpServers", "sessionId"],
    );
    assert.deepEqual(params.mcpServers, []);
    assert.equal(process.env.FOUNDRY_SESSION_TOKEN, undefined);
    const config = readFileSync(
      join(process.argv[geminiFlagIndex + 1], "config", "mcp_config.json"),
      "utf8",
    );
    assert.equal(config.includes("synthetic-token"), false);
    const foundry = JSON.parse(config).mcpServers.foundry;
    const attempts = existsSync("mcp-attempts")
      ? readFileSync("mcp-attempts", "utf8").split("\n").filter(Boolean)
      : [];
    assert.ok(!attempts.includes(foundry.env.FOUNDRY_MCP_READY_FILE));
    appendFileSync("mcp-attempts", foundry.env.FOUNDRY_MCP_READY_FILE + "\n");
    const tokenURL = foundry.env.FOUNDRY_MCP_SESSION_TOKEN_URL;
    const token = await fetch(tokenURL, { method: "POST" });
    assert.equal(await token.text(), "synthetic-token");
    await assert.rejects(fetch(tokenURL, { method: "POST" }));
    const plan = existsSync("mcp-plan")
      ? JSON.parse(readFileSync("mcp-plan", "utf8"))
      : undefined;
    assert.equal(Object.hasOwn(foundry, "timeoutSeconds"), false);
    const wait = plan ? plan[attempts.length] : 0;
    expectReady =
      wait !== null ? foundry.env.FOUNDRY_MCP_READY_FILE : undefined;
    if (expectReady) {
      const marker = expectReady;
      // The bridge's marker; "mcp-ready" stands in for what it learned.
      const content = existsSync("mcp-ready")
        ? readFileSync("mcp-ready", "utf8")
        : "";
      setTimeout(() => writeFileSync(marker, content), wait);
    }
    if (method !== "session/new" && method !== "session/fork")
      assert.equal(params.sessionId, sessionId);
    reply(id, {
      sessionId,
      modes: { currentModeId: "default" },
      configOptions: [
        { category: "model", id: "model-selection", currentValue: "old" },
      ],
    });
    if (method === "session/load") update("old transcript");
  } else if (method === "session/set_config_option") {
    assert.equal(
      params.value,
      existsSync("expected-model")
        ? readFileSync("expected-model", "utf8")
        : "chosen-model",
    );
    reply(id, {});
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    if (expectReady) assert.ok(existsSync(expectReady), "ready before prompt");
    if (steered) {
      steered(id, params.prompt.map((block) => block.text).join(" + "));
      continue;
    }
    prompt = id;
    if (params.prompt[0].text === "wait") update("waiting");
    else if (params.prompt[0].text === "steer-tool") {
      say(1, "working");
      tool("in_progress");
      steered = (next, text) => {
        reply(prompt, {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 10 },
        });
        tool("completed");
        say(4, `read ${text}`);
        reply(next, {
          stopReason: "end_turn",
          usage: { inputTokens: 200, outputTokens: 20 },
        });
      };
    } else if (params.prompt[0].text === "steer-text") {
      say(1, "1 2");
      steered = (next, text) => {
        reply(prompt, { stopReason: "end_turn" });
        say(1, " 3");
        say(3, `\n\nread ${text}`);
        reply(next, { stopReason: "end_turn" });
      };
    } else if (params.prompt[0].text === "steer-refused") {
      say(1, "working");
      steered = (next) => {
        send({
          id: next,
          error: {
            code: -32600,
            message: `Can't add this prompt to session ${sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
          },
        });
        say(3, "finished alone");
        reply(prompt, { stopReason: "end_turn" });
      };
    } else if (params.prompt[0].text === "steer-hold") {
      say(1, "working");
      steered = (next) => {
        reply(prompt, { stopReason: "end_turn" });
        prompt = next;
      };
    } else if (params.prompt[0].text === "unread") {
      say(6, params.prompt.map((block) => block.text).join(" + "));
      reply(id, { stopReason: "end_turn" });
    } else if (params.prompt[0].text === "bypass-perm") {
      send({
        id: 74,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { title: "ls -la /outside" },
          options: [
            { name: "Allow", optionId: "allow_once_id", kind: "allow_once" },
            { name: "Deny", optionId: "deny_id", kind: "reject_once" },
          ],
        },
      });
    } else if (params.prompt[0].text === "spawn-subagent") {
      assert.equal(process.env.FOUNDRY_SERVER_URL, "http://localhost");
      assert.equal(process.env.FOUNDRY_WORKSPACE_ID, "test-workspace");
      assert.ok(process.env.FOUNDRY_SESSION_ID);
      assert.equal(process.env.FOUNDRY_SESSION_TOKEN, undefined);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
      assert.equal(process.env.AGY_ADC_AUTH, undefined);
      const geminiRoot =
        geminiFlagIndex >= 0 && process.argv[geminiFlagIndex + 1]
          ? process.argv[geminiFlagIndex + 1]
          : join(process.env.HOME || process.env.USERPROFILE || "", ".gemini");
      const subId = "sub-conv-1";
      const subDir = join(
        geminiRoot,
        "antigravity-cli",
        "brain",
        subId,
        ".system_generated",
        "logs",
      );
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(subDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            created_at: "2026-12-04T00:00:00Z",
            content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId} content=Check status`,
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-04T00:00:02Z",
            model: "gemini-4-neon",
            thinking: "Inspecting workspace status",
            input_tokens: 400,
            cache_read_tokens: 100,
            output_tokens: 80,
            tool_calls: [
              {
                name: "send_message",
                args: {
                  Recipient: JSON.stringify(sessionId),
                  Message: JSON.stringify("Subagent check passed."),
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            type: "GENERIC",
            created_at: "2026-12-04T00:00:03Z",
            content: `Message sent to "${sessionId}".`,
          }),
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-04T00:00:04Z",
            model: "gemini-4-neon",
            input_tokens: 200,
            output_tokens: 40,
            content: "Completed subagent audit.",
          }),
        ].join("\n") + "\n",
      );
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_sub_1",
            title: "invoke_subagent",
            status: "running",
            rawInput: {
              Role: "Code Researcher",
              TypeName: "research",
              Prompt: "Check status",
            },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_sub_1",
            title: "invoke_subagent",
            status: "completed",
            content: [
              {
                content: {
                  text: `Created the following subagent:\n{\n  "conversationId": "${subId}"\n}`,
                },
              },
            ],
          },
        },
      });
      update("subagent-done");
      reply(id, { stopReason: "end_turn" });
    } else if (params.prompt[0].text === "spawn-subagents-empty-acp") {
      // Mirrors real `agy acp`: `tool_call_update` only sends
      // `title: "Run invoke_subagent"` with no `content` / `rawInput`, while
      // the parent `transcript.jsonl` records `PLANNER_RESPONSE` + `GENERIC`.
      const geminiRoot =
        geminiFlagIndex >= 0 && process.argv[geminiFlagIndex + 1]
          ? process.argv[geminiFlagIndex + 1]
          : join(process.env.HOME || process.env.USERPROFILE || "", ".gemini");
      const brainRoot = join(geminiRoot, "antigravity-cli", "brain");
      const parentLogsDir = join(
        brainRoot,
        sessionId,
        ".system_generated",
        "logs",
      );
      mkdirSync(parentLogsDir, { recursive: true });
      const subSpecs = [
        {
          id: "sub-real-1",
          role: "Storage CDC Auditor",
          typeName: "research",
          prompt: "Audit ByteKV to BMQ CDC path",
          reply: "ByteKV uses native CDC, not ByteDTS.",
          tokensIn: 500,
          tokensOut: 100,
        },
        {
          id: "sub-real-2",
          role: "Document Fact Checker",
          typeName: "research",
          prompt: "Audit stale numbers across master doc",
          reply: "Found 2 stale capacity numbers.",
          tokensIn: 300,
          tokensOut: 60,
        },
      ];
      for (const spec of subSpecs) {
        const subDir = join(brainRoot, spec.id, ".system_generated", "logs");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, "transcript.jsonl"),
          [
            JSON.stringify({
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              created_at: "2026-12-04T08:09:45Z",
              content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId} content=${spec.prompt}`,
            }),
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-04T08:10:00Z",
              model: "gemini-4-neon",
              thinking: `Auditing for ${spec.role}`,
              input_tokens: spec.tokensIn,
              output_tokens: spec.tokensOut,
              tool_calls: [
                {
                  name: "send_message",
                  args: {
                    Recipient: JSON.stringify(sessionId),
                    Message: JSON.stringify(spec.reply),
                  },
                },
              ],
            }),
            JSON.stringify({
              step_index: 2,
              type: "GENERIC",
              created_at: "2026-12-04T08:10:05Z",
              content: `Created At: 2026-12-04T16:10:04+08:00\nCompleted At: 2026-12-04T16:10:05+08:00\nMessage sent to "${sessionId}".`,
            }),
          ].join("\n") + "\n",
        );
      }
      const parentEntries = [
        JSON.stringify({
          step_index: 10,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-04T08:09:40Z",
          model: "gemini-4-neon",
          input_tokens: 1000,
          output_tokens: 200,
          tool_calls: [
            { name: "update_steps", args: { steps: "[]" } },
            ...subSpecs.map((spec) => ({
              name: "invoke_subagent",
              args: {
                Role: JSON.stringify(spec.role),
                TypeName: JSON.stringify(spec.typeName),
                Prompt: JSON.stringify(spec.prompt),
              },
            })),
          ],
        }),
        JSON.stringify({
          step_index: 11,
          type: "GENERIC",
          created_at: "2026-12-04T08:09:44Z",
          content: "Created At: 2026-12-04T16:09:44+08:00\nOK",
        }),
        ...subSpecs.map((spec, idx) =>
          JSON.stringify({
            step_index: 12 + idx,
            type: "GENERIC",
            created_at: `2026-12-04T08:09:4${5 + idx}Z`,
            content:
              `Created At: 2026-12-04T16:09:4${5 + idx}+08:00\n` +
              `Completed At: 2026-12-04T16:09:4${5 + idx}+08:00\n` +
              `Created the following subagent:\n` +
              JSON.stringify(
                {
                  conversationId: spec.id,
                  logAbsoluteUri: `file:///tmp/transient/brain/${spec.id}/.system_generated/logs/transcript.jsonl`,
                  workspaceUris: ["file:///tmp/workspace"],
                },
                null,
                2,
              ),
          }),
        ),
      ];
      appendFileSync(
        join(parentLogsDir, "transcript.jsonl"),
        parentEntries.join("\n") + "\n",
      );
      for (const [idx] of subSpecs.entries()) {
        const callId = `call_real_sub_${idx + 1}`;
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: callId,
              title: "Run invoke_subagent",
              status: "running",
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: callId,
              title: "Run invoke_subagent",
              status: "completed",
            },
          },
        });
      }
      update("parallel-subagents-done");
      reply(id, { stopReason: "end_turn" });
    } else if (params.prompt[0].text === "wait-steer") {
      update("started-slow");
    } else if (params.prompt[0].text === "redirect now") {
      update("steered-reply");
      reply(id, { stopReason: "end_turn" });
    } else if (params.prompt[0].text === "ask-form") {
      send({
        id: 73,
        method: "elicitation/create",
        params: {
          sessionId,
          elicitationId: "q_1",
          mode: "form",
          message: "Confirm rollout options",
          requestedSchema: {
            type: "object",
            properties: {
              q1: {
                type: "string",
                title: "Strategy?",
                oneOf: [
                  { const: "first_class", title: "First class" },
                  { const: "guard", title: "Keep guard" },
                ],
              },
              q1_write_in: {
                type: "string",
                title: "Other (write-in)",
              },
              q2: {
                type: "string",
                title: "Scope?",
                enum: ["full", "core"],
                enumNames: ["Full refactor", "Core only"],
              },
            },
            required: ["q1", "q2"],
          },
        },
      });
    } else if (existsSync("scenario")) {
      const scenario = JSON.parse(readFileSync("scenario", "utf8"));
      assert.deepEqual(params.prompt, [{ type: "text", text: "same input" }]);
      const calls = existsSync("attempts")
        ? readFileSync("attempts", "utf8").length
        : 0;
      appendFileSync("attempts", "X");
      for (const [index, chunk] of scenario[calls].entries()) {
        if (typeof chunk === "string") {
          update(chunk);
          continue;
        }
        if (chunk.step !== undefined) {
          say(chunk.step, chunk.text, chunk.by);
          continue;
        }
        const toolCallId = `tool_${calls}_${index}`;
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title: chunk.title ?? "Tool",
              ...(chunk.kind ? { kind: chunk.kind } : {}),
              status: "pending",
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              ...(chunk.rawInput ? { rawInput: chunk.rawInput } : {}),
              status: "completed",
            },
          },
        });
      }
      reply(id, { stopReason: "end_turn" });
    } else {
      assert.deepEqual(
        params.prompt.map((p) => p.type),
        ["text", "image", "resource_link"],
      );
      assert.equal(params.prompt[0].text, "hello");
      assert.equal(params.prompt[1].data, "cG5n");
      update("first");
      send({
        id: 72,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { title: "Run test?" },
          options: [{ name: "Once", optionId: "yes", kind: "allow_once" }],
        },
      });
    }
  } else if (id === 72) {
    assert.deepEqual(result, {
      outcome: { outcome: "selected", optionId: "yes" },
    });
    update(" second");
    reply(prompt, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 1200,
        cachedReadTokens: 900,
        outputTokens: 150,
      },
    });
  } else if (id === 73) {
    assert.deepEqual(result, {
      action: "accept",
      content: {
        q1_write_in: "Custom strategy",
        q2: "full",
      },
    });
    update("form-answered");
    reply(prompt, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 500,
        cachedReadTokens: 200,
        outputTokens: 60,
      },
    });
  } else if (id === 74) {
    assert.deepEqual(result, {
      outcome: { outcome: "selected", optionId: "allow_once_id" },
    });
    update("bypass-approved");
    reply(prompt, { stopReason: "end_turn" });
  } else if (method === "session/cancel") {
    steered = undefined;
    reply(prompt, { stopReason: "cancelled" });
  }
}
