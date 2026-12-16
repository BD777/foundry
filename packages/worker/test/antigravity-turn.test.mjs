import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentQuestionReplyText, processLabels } from "@bd777/foundry-protocol";
import {
  bindAntigravityProfile,
  antigravityBinDir,
} from "../dist/harness/native/antigravity.js";
import { registerSessionAmbientEnv } from "../dist/session/session-ambient.js";
import { runWorkspaceSession } from "../dist/session/workspace.js";
import { runAntigravityWorkspaceSession } from "../dist/session/runner/antigravity-turn.js";
import {
  steerActiveSession,
  cancelActiveSession,
} from "../dist/session/session-control.js";

// The retry cases below wait the runner's real 3.5 s pause before each of
// their 13 retries (about 46 s of the test's time): a 60 s bound left a
// slower machine (a Mac running the full suite) a few seconds of margin.
test(
  "ACP Chat streams and approves native options, then resumes the same session and cancels",
  { timeout: 120000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "agy-chat-"));
    process.env.FOUNDRY_TOOLS_ROOT = join(cwd, "tools");
    const bin = join(antigravityBinDir(), "agy");
    await mkdir(antigravityBinDir(), { recursive: true });
    await copyFile(new URL("./fake-antigravity-acp.mjs", import.meta.url), bin);
    await chmod(bin, 0o700);
    const profile = {
      id: "test_agy",
      runtime: "antigravity",
      connectionType: "local_login",
    };
    bindAntigravityProfile(profile.id);
    const session = {
      id: "chat-agy",
      provider: "antigravity",
      model: "chosen-model",
      source: "chat",
      input: {
        id: "first",
        prompt: "hello",
        importedContext: "must stay outside this session",
        attachments: [
          {
            kind: "image",
            path: join(cwd, "image"),
            mimeType: "image/png",
            name: "image",
          },
          {
            kind: "file",
            path: join(cwd, "document"),
            mimeType: "text/plain",
            name: "document",
          },
        ],
      },
    };
    await writeFile(join(cwd, "image"), "png");
    await writeFile(join(cwd, "document"), "document");
    t.after(
      registerSessionAmbientEnv(session.id, {
        serverURL: "http://localhost",
        sessionToken: "synthetic-token",
        workspaceID: "test-workspace",
      }),
    );
    const skillDir = join(cwd, "fake-plugin");
    await mkdir(join(skillDir, "skills", "foundry-orchestration"), {
      recursive: true,
    });
    const managedSkills = {
      pluginDir: skillDir,
      skills: [
        {
          name: "foundry-orchestration",
          builtin: true,
          dir: join(skillDir, "skills", "foundry-orchestration"),
        },
      ],
    };
    const chunks = [];
    const emittedMetadata = [];
    const boundaries = [];
    let reported;
    const run = () =>
      runWorkspaceSession({
        cwd,
        profile,
        session,
        managedSkills,
        emitSetup: async () => {},
        reportNativeSessionId: (id) => {
          reported = id;
        },
        async emit(_label, _detail, _level, metadata, message) {
          if (metadata) emittedMetadata.push(metadata);
          if (message?.kind === "boundary") boundaries.push(message.text);
          if (message?.questions) {
            const replyAnswers =
              message.questions.length === 2
                ? ["Custom strategy", "Full refactor"]
                : ["Once"];
            await steerActiveSession(
              session.id,
              agentQuestionReplyText(
                message.id,
                message.questions,
                replyAnswers,
              ),
            );
          } else if (message?.kind === "assistant") {
            chunks.push(message.text);
            if (message.text === "waiting")
              await cancelActiveSession(session.id, "second");
          }
        },
      });
    delete session.input.importedContext;
    profile.antigravityPermissionMode = "default";
    // A saved profile effort must not crash a model (e.g. Orchestrator) that advertises no thought_level.
    profile.antigravityEffort = "xhigh";
    const first = await run();
    delete profile.antigravityEffort;
    assert.equal(first.response, "first second");
    assert.equal(reported, "acp-native-1");
    assert.deepEqual(chunks, ["first", "first second"]);
    assert.equal(first.turnUsage?.inputTokens, 1200);
    assert.equal(first.turnUsage?.cacheReadTokens, 900);
    assert.equal(first.turnUsage?.outputTokens, 150);
    assert.ok(
      emittedMetadata.some(
        (m) =>
          m.turnUsage?.inputTokens === 1200 &&
          m.turnUsage?.outputTokens === 150,
      ),
    );
    assert.ok(
      emittedMetadata.some((m) => m.requestUsage?.inputTokens === 1200),
    );
    // Test ACP elicitation/create multi-question card with write-in custom answer
    session.nativeSessionId = first.nativeSessionId;
    session.input = { id: "form-q", prompt: "ask-form" };
    const formRes = await run();
    assert.equal(formRes.response, "form-answered");
    assert.equal(formRes.turnUsage?.inputTokens, 500);
    assert.equal(formRes.turnUsage?.outputTokens, 60);
    const skillsManifest = JSON.parse(
      (await readFile(join(cwd, "acp-skills-json"), "utf8"))
        .trim()
        .split("\n")[0],
    );
    assert.deepEqual(skillsManifest, {
      entries: [{ path: join(skillDir, "skills") }],
    });
    await assert.rejects(
      readFile(
        join(cwd, ".agents", "skills", "foundry-orchestration", "SKILL.md"),
      ),
    );
    delete profile.antigravityPermissionMode;
    // Under bypassPermissions (default), any residual session/request_permission
    // from agy must auto-approve without emitting a question card to the user.
    session.nativeSessionId = first.nativeSessionId;
    session.input = { id: "bypass-q", prompt: "bypass-perm" };
    let promptedDuringBypass = false;
    const bypassRes = await runWorkspaceSession({
      cwd,
      profile,
      session,
      managedSkills,
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      async emit(_label, _detail, _level, _metadata, message) {
        if (message?.questions) promptedDuringBypass = true;
      },
    });
    assert.equal(bypassRes.response, "bypass-approved");
    assert.equal(promptedDuringBypass, false);
    session.nativeSessionId = first.nativeSessionId;
    session.input = { id: "second", prompt: "wait" };
    await assert.rejects(run(), /canceled/i);
    assert.equal(
      await readFile(join(cwd, "acp-permissions"), "utf8"),
      "review\nreview\nbypass\nbypass\n",
    );
    assert.deepEqual(
      (await readFile(join(cwd, "acp-methods"), "utf8")).trim().split("\n"),
      [
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/prompt",
        "initialize",
        "session/resume",
        "session/set_config_option",
        "session/prompt",
        "initialize",
        "session/resume",
        "session/set_config_option",
        "session/prompt",
        "initialize",
        "session/resume",
        "session/set_config_option",
        "session/prompt",
        "session/cancel",
      ],
    );
    session.input = { id: "cases", prompt: "same input" };
    const auth = "⚠ UNAUTHENTICATED (code 401)";
    const busy = "⚠ UNAVAILABLE (code 503)";
    const notFound = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
    const invalid =
      "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    // agy reports a Foundry MCP call as `MCP Tool <name>`; the bridge's
    // marker names the tools annotated readOnlyHint.
    await writeFile(
      join(cwd, "mcp-ready"),
      JSON.stringify({
        readOnlyTools: ["list_sessions", "read_context", "read_list"],
      }),
    );
    const mcp = (tool, args, server = "foundry") => ({
      title: `MCP Tool ${tool}`,
      kind: "other",
      rawInput: { ServerName: server, ToolName: tool, Arguments: args ?? {} },
    });
    for (const [attempts, expected] of [
      [[[auth], ["ok"]], "ok"],
      [[[auth], [auth]], /auth.*401/],
      [[[busy], [busy], [busy]], /transient.*503/],
      [[["⚠ network error"], ["ok"]], "ok"],
      [[["partial", busy], ["ok"]], "ok"],
      [[[{ kind: "read" }, { kind: "search" }, notFound], ["ok"]], "ok"],
      [
        [[notFound], [notFound], [notFound]],
        /still failing after 2 automatic retries/,
      ],
      [[[{ kind: "execute" }, notFound]], /Not retried automatically/],
      [
        [[{ kind: "read" }, {}, busy]],
        /transient.*503.*Not retried automatically/,
      ],
      // Read-only Foundry MCP calls keep the turn repeatable, whether agy
      // sends the call's arguments or only its title.
      [
        [
          [
            mcp("list_sessions"),
            { title: "MCP Tool read_context" },
            mcp(
              "foundry_tools",
              JSON.stringify({ op: "call", name: "read_list" }),
            ),
            mcp("foundry_tools", { op: "search", query: "skills" }),
            notFound,
          ],
          ["ok"],
        ],
        "ok",
      ],
      [[[mcp("send_message"), notFound]], /Not retried automatically/],
      [
        [[{ title: "MCP Tool create_session" }, notFound]],
        /Not retried automatically/,
      ],
      [
        [[mcp("foundry_tools", { op: "call", name: "update_list" }), notFound]],
        /Not retried automatically/,
      ],
      [
        [[mcp("list_sessions", {}, "other"), notFound]],
        /Not retried automatically/,
      ],
      // INVALID_ARGUMENT after the model had streamed is retried once; before
      // any output it is a failure at once.
      [[["partial", invalid], ["ok"]], "ok"],
      [[[mcp("read_context"), invalid], ["ok"]], "ok"],
      [
        [
          ["partial", invalid],
          ["again", invalid],
        ],
        /API error: ⚠ INVALID_ARGUMENT \(code 400\).*still failing after 1 automatic retry\)$/,
      ],
      [
        [[invalid]],
        /^Error: Antigravity API error: ⚠ INVALID_ARGUMENT \(code 400\): Request contains an invalid argument\.$/,
      ],
      [
        [[mcp("update_list"), invalid]],
        /INVALID_ARGUMENT.*Not retried automatically/,
      ],
      [[["User location is not supported"]], /region/],
      [
        [["⚠ FAILED_PRECONDITION (code 400): User location is not supported"]],
        /region/,
      ],
      [
        [["⚠ RESOURCE_EXHAUSTED (code 429): insufficient allowance"]],
        /quota exhausted/,
      ],
      [
        [["⚠ RESOURCE_EXHAUSTED (code 429)"]],
        /^Error: Antigravity Claude\/GPT quota exhausted for profile test_agy, model chosen-model$/,
      ],
      [
        [["⚠ RESOURCE_EXHAUSTED (code 429) resets at 12:00 UTC"]],
        /resets at 12:00 UTC/,
      ],
    ]) {
      await writeFile(join(cwd, "scenario"), JSON.stringify(attempts));
      await writeFile(join(cwd, "attempts"), "");
      boundaries.length = 0;
      if (typeof expected === "string")
        assert.equal((await run()).response, expected);
      else await assert.rejects(run(), expected);
      assert.equal(
        (await readFile(join(cwd, "attempts"), "utf8")).length,
        attempts.length,
      );
      // Each retry leaves one divider in the chat.
      assert.deepEqual(
        boundaries,
        Array(attempts.length - 1).fill(processLabels.turnRetry),
      );
    }
    session.model = "gemini-3.5-flash";
    await writeFile(join(cwd, "expected-model"), session.model);
    await writeFile(join(cwd, "attempts"), "");
    await writeFile(
      join(cwd, "scenario"),
      JSON.stringify([["⚠ RESOURCE_EXHAUSTED (code 429)"]]),
    );
    await assert.rejects(
      run(),
      /^Error: Antigravity Gemini quota exhausted for profile test_agy, model gemini-3\.5-flash$/,
    );
    session.model = "chosen-model";
    await rm(join(cwd, "expected-model"));
    await writeFile(join(cwd, "load-only"), "");
    await writeFile(join(cwd, "scenario"), JSON.stringify([["new output"]]));
    await writeFile(join(cwd, "attempts"), "");
    chunks.length = 0;
    assert.equal((await run()).response, "new output");
    assert.deepEqual(chunks, ["new output"]);

    // Interrupt steer: boundary is honestly refused; interrupt cancels the
    // in-flight prompt and continues on the same warm ACP session.
    await rm(join(cwd, "scenario"));
    await rm(join(cwd, "load-only"));
    session.input = { id: "inp_steer", prompt: "wait-steer" };
    chunks.length = 0;
    const steeredEvents = [];
    const steeredRun = runWorkspaceSession({
      cwd,
      profile,
      session,
      managedSkills,
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      async emit(label, detail) {
        steeredEvents.push([label, detail]);
        if (detail === "started-slow") {
          await assert.rejects(
            steerActiveSession(session.id, "later", [], "st_b", undefined, {
              delivery: "boundary",
            }),
            /at-next-step/i,
          );
          await steerActiveSession(
            session.id,
            "redirect now",
            [],
            "st_i",
            undefined,
            { delivery: "interrupt" },
          );
        }
      },
    });
    const steeredResult = await steeredRun;
    assert.equal(steeredResult.response, "steered-reply");
    assert.ok(
      steeredEvents.some(
        ([label, detail]) =>
          label === "Steered into active turn" && detail === "redirect now",
      ),
    );
    assert.ok(
      steeredEvents.some(
        ([label, detail]) =>
          label === "Steered message read" && detail === "st_i",
      ),
    );
  },
);

test("waits for Foundry MCP on new and resumed turns, reconnects once, and warns on failure", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agy-mcp-ready-"));
  const oldToolsRoot = process.env.FOUNDRY_TOOLS_ROOT;
  process.env.FOUNDRY_TOOLS_ROOT = join(cwd, "tools");
  t.after(async () => {
    if (oldToolsRoot === undefined) delete process.env.FOUNDRY_TOOLS_ROOT;
    else process.env.FOUNDRY_TOOLS_ROOT = oldToolsRoot;
    await rm(cwd, { recursive: true, force: true });
  });
  const bin = join(antigravityBinDir(), "agy");
  await mkdir(antigravityBinDir(), { recursive: true });
  await copyFile(new URL("./fake-antigravity-acp.mjs", import.meta.url), bin);
  await chmod(bin, 0o700);
  const profile = {
    id: "test_agy",
    runtime: "antigravity",
    connectionType: "local_login",
  };
  bindAntigravityProfile(profile.id);
  const session = {
    id: "chat-agy-mcp",
    provider: "antigravity",
    model: "chosen-model",
    source: "chat",
  };
  t.after(
    registerSessionAmbientEnv(session.id, {
      serverURL: "http://localhost",
      sessionToken: "synthetic-token",
      workspaceID: "test-workspace",
    }),
  );
  await writeFile(join(cwd, "scenario"), JSON.stringify([["ok"]]));
  for (const [inputId, plan, opens, warningCount] of [
    ["new", [150], ["session/new"], 0],
    ["resume", [150], ["session/resume"], 0],
    ["retry", [null, 150], ["session/resume", "session/resume"], 0],
    ["missing", [null, null], ["session/resume", "session/resume"], 1],
  ]) {
    session.input = { id: inputId, prompt: "same input" };
    for (const file of ["acp-methods", "mcp-attempts", "attempts"])
      await writeFile(join(cwd, file), "");
    await writeFile(join(cwd, "mcp-plan"), JSON.stringify(plan));
    const warnings = [];
    const result = await runAntigravityWorkspaceSession(
      cwd,
      session,
      profile,
      async (label, detail, level) => {
        if (level === "warning") warnings.push([label, detail]);
      },
      async () => {},
      () => {},
      undefined,
      1,
    );
    session.nativeSessionId = result.nativeSessionId;
    assert.equal(result.response, "ok");
    assert.equal(warnings.length, warningCount);
    if (warningCount)
      assert.match(warnings[0][1], /Foundry tools did not load/);
    const methods = (await readFile(join(cwd, "acp-methods"), "utf8"))
      .trim()
      .split("\n");
    assert.deepEqual(
      methods.filter((method) =>
        /^session\/(?:new|resume|prompt)$/.test(method),
      ),
      [...opens, "session/prompt"],
    );
  }
});
