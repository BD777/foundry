import assert from "node:assert/strict";
import test from "node:test";
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  processLabels,
  subagentResponseFingerprint,
} from "@bd777/foundry-protocol";
import { currentPlatformHost } from "../dist/platform/host/index.js";
import {
  antigravityBinDir,
  antigravityHome,
  bindAntigravityProfile,
} from "../dist/harness/native/antigravity.js";
import { registerSessionAmbientEnv } from "../dist/session/session-ambient.js";
import { runWorkspaceSession } from "../dist/session/workspace.js";
import {
  listAgentSubagentDigests,
  listAgentSubagents,
  readAgentSubagentTranscript,
} from "../dist/session/tasks/subagent-transcript.js";

async function installFakeAgy(t) {
  await mkdir(antigravityBinDir(), { recursive: true });
  const fakeScript = fileURLToPath(
    new URL("./fake-antigravity-acp.mjs", import.meta.url),
  );
  if (process.platform === "win32") {
    const shim = join(antigravityBinDir(), "agy.cmd");
    const prevBin = process.env.FOUNDRY_ANTIGRAVITY_BIN;
    await writeFile(
      shim,
      `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`,
    );
    process.env.FOUNDRY_ANTIGRAVITY_BIN = shim;
    t.after(() => {
      if (prevBin === undefined) delete process.env.FOUNDRY_ANTIGRAVITY_BIN;
      else process.env.FOUNDRY_ANTIGRAVITY_BIN = prevBin;
    });
    return;
  }
  const bin = join(antigravityBinDir(), "agy");
  await copyFile(fakeScript, bin);
  await chmod(bin, 0o700);
}

test(
  "Antigravity native subagents emit standard subtask events, persist transcripts, and receive Foundry ambient env",
  { timeout: 60000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "agy-subagent-"));
    const prevToolsRoot = process.env.FOUNDRY_TOOLS_ROOT;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevAdcAuth = process.env.AGY_ADC_AUTH;
    process.env.FOUNDRY_TOOLS_ROOT = join(cwd, "tools");
    process.env.GEMINI_API_KEY = "should-be-stripped";
    process.env.AGY_ADC_AUTH = "1";
    t.after(async () => {
      if (prevToolsRoot === undefined) delete process.env.FOUNDRY_TOOLS_ROOT;
      else process.env.FOUNDRY_TOOLS_ROOT = prevToolsRoot;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevAdcAuth === undefined) delete process.env.AGY_ADC_AUTH;
      else process.env.AGY_ADC_AUTH = prevAdcAuth;
      currentPlatformHost.removeTree(cwd);
    });

    await installFakeAgy(t);

    const profile = {
      id: "test_agy_sub",
      runtime: "antigravity",
      connectionType: "local_login",
    };
    bindAntigravityProfile(profile.id);

    const session = {
      id: "sess_agy_sub",
      provider: "antigravity",
      model: "chosen-model",
      source: "chat",
      input: {
        id: "inp_sub_1",
        prompt: "spawn-subagent",
      },
    };
    t.after(
      registerSessionAmbientEnv(session.id, {
        serverURL: "http://localhost",
        sessionToken: "synthetic-token",
        workspaceID: "test-workspace",
      }),
    );

    const events = [];
    const result = await runWorkspaceSession({
      cwd,
      profile,
      session,
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      async emit(label, detail, level, metadata) {
        events.push({ label, detail, level, metadata });
      },
    });
    assert.equal(result.response, "subagent-done");

    const started = events.find(
      (e) => e.label === processLabels.startingSubtask,
    );
    assert.ok(started, "expected Starting subtask event");
    assert.equal(started.detail, "Code Researcher");
    assert.equal(started.metadata?.taskId, "sub-conv-1");
    assert.equal(started.metadata?.taskType, "local_agent");
    assert.equal(started.metadata?.toolUseId, "call_sub_1");
    assert.equal(started.metadata?.subagentType, "research");
    assert.equal(started.metadata?.prompt, "Check status");

    const completed = events.find(
      (e) => e.label === processLabels.subtaskCompleted,
    );
    assert.ok(completed, "expected Subtask completed event");
    assert.equal(completed.metadata?.taskId, "sub-conv-1");
    assert.equal(completed.metadata?.taskType, "local_agent");
    assert.equal(completed.metadata?.taskStatus, "completed");
    assert.equal(completed.metadata?.subagentUsage?.totalTokens, 820);
    assert.equal(completed.metadata?.subagentUsage?.toolUses, 1);

    const summaries = await listAgentSubagents(cwd, session.id);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].taskId, "sub-conv-1");
    assert.equal(summaries[0].title, "Code Researcher");
    assert.equal(summaries[0].subagentType, "research");
    assert.equal(summaries[0].status, "completed");
    assert.equal(summaries[0].prompt, "Check status");
    assert.deepEqual(summaries[0].responseTexts, [
      "Subagent check passed.",
      "Completed subagent audit.",
    ]);
    assert.equal(summaries[0].usage?.totalTokens, 820);

    const digests = await listAgentSubagentDigests(cwd, session.id);
    assert.equal(digests.length, 1);
    assert.equal(digests[0].taskId, "sub-conv-1");
    assert.deepEqual(digests[0].responseFingerprints, [
      subagentResponseFingerprint("Subagent check passed."),
      subagentResponseFingerprint("Completed subagent audit."),
    ]);

    const transcript = await readAgentSubagentTranscript(
      cwd,
      session.id,
      "sub-conv-1",
    );
    assert.equal(transcript.taskId, "sub-conv-1");
    assert.equal(transcript.status, "completed");
    assert.equal(transcript.title, "Code Researcher");
    assert.equal(transcript.messages[0].role, "user");
    assert.equal(transcript.messages[0].content, "Check status");
    assert.ok(
      transcript.messages.some(
        (m) =>
          m.kind === "reasoning" && m.content.includes("Inspecting workspace"),
      ),
    );
    assert.ok(
      transcript.messages.some(
        (m) =>
          m.kind === "assistant" &&
          m.content.includes("Completed subagent audit."),
      ),
    );
  },
);

test(
  "Antigravity discovers parallel subagents from parent transcript when ACP tool_call_update omits content and preserves prior-turn subagents on resume",
  { timeout: 60000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "agy-subagent-real-"));
    const prevToolsRoot = process.env.FOUNDRY_TOOLS_ROOT;
    process.env.FOUNDRY_TOOLS_ROOT = join(cwd, "tools");
    t.after(async () => {
      if (prevToolsRoot === undefined) delete process.env.FOUNDRY_TOOLS_ROOT;
      else process.env.FOUNDRY_TOOLS_ROOT = prevToolsRoot;
      currentPlatformHost.removeTree(cwd);
    });

    await installFakeAgy(t);

    const profile = {
      id: "test_agy_sub_real",
      runtime: "antigravity",
      connectionType: "local_login",
    };
    bindAntigravityProfile(profile.id);

    const parentNativeId = "acp-native-1";
    const brainRoot = join(
      antigravityHome(profile.id),
      ".gemini",
      "antigravity-cli",
      "brain",
    );
    const priorSubId = "sub-prior-turn-0";
    const priorSubDir = join(
      brainRoot,
      priorSubId,
      ".system_generated",
      "logs",
    );
    const parentLogsDir = join(
      brainRoot,
      parentNativeId,
      ".system_generated",
      "logs",
    );
    await mkdir(priorSubDir, { recursive: true });
    await mkdir(parentLogsDir, { recursive: true });
    await writeFile(
      join(priorSubDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-03T17:26:00Z",
          input_tokens: 120,
          output_tokens: 30,
          content: "Prior turn research done.",
        }),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(parentLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-03T17:25:00Z",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: {
                Role: JSON.stringify("Prior Researcher"),
                TypeName: JSON.stringify("research"),
                Prompt: JSON.stringify("Earlier audit"),
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          created_at: "2026-12-03T17:25:10Z",
          content:
            "Created At: 2026-12-04T01:25:10+08:00\nCreated the following subagent:\n" +
            JSON.stringify({ conversationId: priorSubId }, null, 2),
        }),
      ].join("\n") + "\n",
    );

    const session = {
      id: "sess_agy_sub_real",
      provider: "antigravity",
      nativeSessionId: parentNativeId,
      model: "chosen-model",
      source: "chat",
      input: {
        id: "inp_sub_real_1",
        prompt: "spawn-subagents-empty-acp",
      },
    };
    t.after(
      registerSessionAmbientEnv(session.id, {
        serverURL: "http://localhost",
        sessionToken: "synthetic-token",
        workspaceID: "test-workspace",
      }),
    );

    const events = [];
    const result = await runWorkspaceSession({
      cwd,
      profile,
      session,
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      async emit(label, detail, level, metadata) {
        events.push({ label, detail, level, metadata });
      },
    });
    assert.equal(result.response, "parallel-subagents-done");

    const startedEvents = events.filter(
      (e) => e.label === processLabels.startingSubtask,
    );
    assert.equal(
      startedEvents.length,
      2,
      "should emit Starting subtask only for the 2 new subagents",
    );
    assert.deepEqual(
      startedEvents.map((e) => ({
        detail: e.detail,
        taskId: e.metadata?.taskId,
        toolUseId: e.metadata?.toolUseId,
        subagentType: e.metadata?.subagentType,
      })),
      [
        {
          detail: "Storage CDC Auditor",
          taskId: "sub-real-1",
          toolUseId: "call_real_sub_1",
          subagentType: "research",
        },
        {
          detail: "Document Fact Checker",
          taskId: "sub-real-2",
          toolUseId: "call_real_sub_2",
          subagentType: "research",
        },
      ],
    );

    const completedEvents = events.filter(
      (e) => e.label === processLabels.subtaskCompleted,
    );
    assert.equal(completedEvents.length, 2);
    assert.deepEqual(
      completedEvents.map((e) => ({
        taskId: e.metadata?.taskId,
        tokens: e.metadata?.subagentUsage?.totalTokens,
      })),
      [
        { taskId: "sub-real-1", tokens: 600 },
        { taskId: "sub-real-2", tokens: 360 },
      ],
    );

    // Manifest includes the seeded prior-turn subagent plus both new subagents.
    const summaries = await listAgentSubagents(cwd, session.id);
    assert.equal(summaries.length, 3);
    assert.deepEqual(
      summaries.map((s) => ({
        taskId: s.taskId,
        title: s.title,
        status: s.status,
      })),
      [
        {
          taskId: priorSubId,
          title: "Prior Researcher",
          status: "completed",
        },
        {
          taskId: "sub-real-1",
          title: "Storage CDC Auditor",
          status: "completed",
        },
        {
          taskId: "sub-real-2",
          title: "Document Fact Checker",
          status: "completed",
        },
      ],
    );

    const transcript = await readAgentSubagentTranscript(
      cwd,
      session.id,
      "sub-real-1",
    );
    assert.equal(transcript.title, "Storage CDC Auditor");
    assert.equal(transcript.status, "completed");
    assert.equal(
      transcript.messages[0].content,
      "Audit ByteKV to BMQ CDC path",
    );
  },
);
