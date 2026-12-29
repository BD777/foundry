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
import {
  acpDiffText,
  runAntigravityWorkspaceSession,
} from "../dist/session/runner/antigravity-turn.js";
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

    // Interrupt steer: cancels the in-flight prompt and continues on the same
    // warm ACP session.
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

/** A signed-in profile running the fake agy in a workspace of its own. */
async function fakeAgyChat(t, sessionId) {
  const cwd = await mkdtemp(join(tmpdir(), "agy-dev431-"));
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
    id: `agy_${sessionId.replaceAll("-", "_")}`,
    runtime: "antigravity",
    connectionType: "local_login",
  };
  bindAntigravityProfile(profile.id);
  const session = {
    id: sessionId,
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
  /** Runs one turn; onText sees each answer text as it streams. */
  const run = async (prompt, onText = () => {}) => {
    session.input = { id: `in_${prompt}`, prompt };
    const events = [];
    const messages = new Map();
    const result = await runAntigravityWorkspaceSession(
      cwd,
      session,
      profile,
      async (label, detail, level, _metadata, message) => {
        events.push([label, detail, level]);
        if (message?.kind === "assistant") {
          messages.set(message.id, message.text);
          onText(message.text);
        }
      },
      async () => {},
      () => {},
      undefined,
      1,
    );
    return { result, events, messages: [...messages.values()] };
  };
  const methods = async () =>
    (await readFile(join(cwd, "acp-methods"), "utf8")).trim().split("\n");
  return { cwd, session, run, methods };
}

test("a message steered at the next step joins the running turn", async (t) => {
  const { session, run, methods } = await fakeAgyChat(t, "agy-steer");
  const steer = (text, id, delivery = "boundary") =>
    steerActiveSession(session.id, text, [], id, undefined, { delivery });
  /** Steers once, when the answer first shows `text`; never inside the emit. */
  const when = (text, act) => {
    let steering;
    return {
      onText: (shown) => {
        if (shown === text) steering ??= act();
      },
      settled: () => steering,
    };
  };

  // While a tool runs: nothing is canceled, and the usage covers both prompts.
  let step = when("working", () => steer("also this", "st_tool"));
  let turn = await run("steer-tool", step.onText);
  await step.settled();
  assert.equal(turn.result.response, "read also this");
  assert.deepEqual(turn.messages, ["working", "read also this"]);
  assert.ok(!(await methods()).includes("session/cancel"));
  assert.ok(
    turn.events.some(
      ([label, detail]) =>
        label === "Steered into active turn" && detail === "also this",
    ),
  );
  assert.deepEqual(
    turn.events.filter(([label]) => label === "Steered message read"),
    [["Steered message read", "st_tool", "info"]],
  );

  // While text streams: the running answer finishes, and the reply to the
  // message is an answer of its own.
  step = when("1 2", () => steer("stop", "st_text"));
  turn = await run("steer-text", step.onText);
  await step.settled();
  assert.deepEqual(turn.messages, ["1 2 3", "\n\nread stop"]);
  assert.equal(turn.result.response, "\n\nread stop");

  // agy refuses it: the message stays with the server, the turn goes on.
  step = when("working", () =>
    assert.rejects(steer("later", "st_refused"), {
      name: "SessionNotSteerableError",
    }),
  );
  turn = await run("steer-refused", step.onText);
  await step.settled();
  assert.equal(turn.result.response, "workingfinished alone");
  assert.ok(
    !turn.events.some(([label]) => label === "Steered into active turn"),
  );

  // Stopping the turn after a steer stops the prompt that took it over.
  step = when("working", async () => {
    await steer("held", "st_held");
    await cancelActiveSession(session.id, "in_steer-hold");
  });
  await assert.rejects(run("steer-hold", step.onText), /canceled/i);
  await step.settled();

  // An interrupt drops what the turn had not read, so it is sent along.
  step = when("working", async () => {
    await steer("unread", "st_unread");
    await steer("redirect", "st_redirect", "interrupt");
  });
  turn = await run("steer-hold", step.onText);
  await step.settled();
  assert.equal(turn.result.response, "unread + redirect");
  assert.deepEqual(
    turn.events
      .filter(([label]) => label === "Steered message read")
      .map(([, detail]) => detail),
    ["st_unread", "st_redirect"],
  );
});

test("agy's own closing message is a failure; the model's ⚠ line is not", async (t) => {
  const { cwd, run } = await fakeAgyChat(t, "agy-failures");
  const timedOut =
    "\n⚠ The request timed out waiting for a response from the server. Please try again.\n";
  const network =
    "\n⚠ There was a network issue connecting to the server, please try again.\n";
  let step = 0;
  const agy = (text) => ({ step: ++step, text, by: "agy" });
  const model = (text) => ({ step: ++step, text });
  for (const [attempts, expected] of [
    [[[model("done\n⚠ This is only a note.")]], "done\n⚠ This is only a note."],
    [
      [[model("⚠ The request timed out in your test, not here.")]],
      "⚠ The request timed out in your test, not here.",
    ],
    [[[agy(timedOut)], [model("ok")]], "ok"],
    [[[model("partial"), agy(network)], [model("ok")]], "ok"],
    [
      [
        [
          agy(
            "\n⚠ Unable to establish a secure connection due to a TLS certificate error. Check your network proxy or system certificate settings.\n",
          ),
        ],
      ],
      /^Error: Antigravity error: ⚠ Unable to establish a secure connection/,
    ],
    [
      [[agy("\n⚠ This account is not eligible for Antigravity.\n")]],
      /^Error: Antigravity error: ⚠ This account is not eligible/,
    ],
    [
      [[agy("\n⚠ You have exhausted your quota on this model.\n")]],
      /quota exhausted for profile/,
    ],
  ]) {
    await writeFile(join(cwd, "scenario"), JSON.stringify(attempts));
    await writeFile(join(cwd, "attempts"), "");
    if (typeof expected === "string")
      assert.equal((await run("same input")).result.response, expected);
    else await assert.rejects(run("same input"), expected);
    assert.equal(
      (await readFile(join(cwd, "attempts"), "utf8")).length,
      attempts.length,
    );
  }
});

test("a fork starts from agy's copy, or from Foundry's conversation without one", async (t) => {
  const { cwd, session, run, methods } = await fakeAgyChat(t, "agy-fork");
  await writeFile(join(cwd, "scenario"), JSON.stringify([["ok"]]));
  const opens = async () =>
    (await methods()).filter((method) =>
      /^session\/(?:new|fork|resume)$/.test(method),
    );
  for (const [source, expected, warned] of [
    ["acp-source", ["session/fork"], false],
    ["acp-gone", ["session/fork", "session/new"], true],
  ]) {
    await writeFile(join(cwd, "acp-methods"), "");
    await writeFile(join(cwd, "attempts"), "");
    session.forkNativeSessionId = source;
    const { result, events } = await run("same input");
    assert.equal(result.nativeSessionId, "acp-native-1");
    assert.deepEqual(await opens(), expected);
    assert.equal(
      events.some(([label]) => label === "Started a new native session"),
      warned,
    );
  }
  // Once it has its own conversation, a fork resumes that one.
  await writeFile(join(cwd, "acp-methods"), "");
  await writeFile(join(cwd, "attempts"), "");
  session.nativeSessionId = "acp-native-1";
  await run("same input");
  assert.deepEqual(await opens(), ["session/resume"]);
});

test("an ACP diff is recorded as the replaced lines or the new file", () => {
  const input = (text) => JSON.parse(/```json\n([\s\S]*)\n```$/.exec(text)[1]);
  assert.deepEqual(
    input(
      acpDiffText({
        type: "diff",
        path: "/w/a.txt",
        oldText: "one\nbeta\nthree\n",
        newText: "one\ngamma\nthree\n",
      }),
    ),
    { file_path: "/w/a.txt", old_string: "beta", new_string: "gamma" },
  );
  assert.deepEqual(
    input(acpDiffText({ type: "diff", path: "/w/b.txt", newText: "new\n" })),
    { file_path: "/w/b.txt", content: "new\n" },
  );
  assert.equal(
    acpDiffText({ type: "diff", path: "/w/c", newText: "x".repeat(30_000) }),
    "/w/c",
  );
  assert.equal(acpDiffText({ content: { text: "plain" } }), undefined);
});
