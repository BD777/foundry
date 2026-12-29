// The choices a person makes beside a message a running turn takes
// (DEV-430): changed natively before the message where the runtime can, and
// named to the person where they wait for the next turn. Offline: the SDK
// is a stand-in.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-choices-")));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
const cli = join(root, "agent-cli");
writeFileSync(cli, "#!/bin/sh\necho 0.0.0-test\n", { mode: 0o755 });
process.env.FOUNDRY_CLAUDE_BIN = cli;
test.after(() => rmSync(root, { recursive: true, force: true }));

register("./fixtures/fake-native-sdk-hooks.mjs", import.meta.url);
const { calls, controls, held } =
  await import("./fixtures/fake-native-sdk.mjs");
const { closeAllActiveRuntimes } =
  await import("../dist/session/runner/active-runtimes.js");
const { runClaudeWorkspaceSession } =
  await import("../dist/session/runner/claude-turn.js");
const { antigravityWaitingChoices } =
  await import("../dist/session/runner/antigravity-turn.js");
const { CodexTurnChoices } =
  await import("../dist/session/runner/codex-choices.js");
const { runCodexStreamedTurn } =
  await import("../dist/session/runner/codex-stream.js");
const { registerActiveSessionSteerTarget, steerActiveSessionOnce } =
  await import("../dist/session/session-control.js");
const { DaemonDispatch } = await import("../dist/daemon/dispatch.js");
const { registerSessionHandlers } =
  await import("../dist/daemon/handlers/sessions.js");
const { activeClaudeRuntimes, activeCodexThreads } =
  await import("../dist/session/session-state.js");
test.after(() => closeAllActiveRuntimes());

const openTurn = "stays open";
held.add(openTurn);
test.beforeEach(() => {
  calls.length = 0;
  controls.supported = true;
  controls.refuse = {};
});

const native = {
  id: "claude_local",
  runtime: "claude",
  label: "Claude",
  connectionType: "local_login",
};

function chat(overrides = {}) {
  const id = `sess_${randomUUID()}`;
  const nativeSessionId = randomUUID();
  const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "p");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${nativeSessionId}.jsonl`), "{}\n");
  const cwd = join(root, `ws-${randomUUID()}`);
  mkdirSync(cwd);
  return {
    cwd,
    session: {
      id,
      threadId: id,
      workspaceId: "ws",
      agentId: "agent",
      deviceId: "dev",
      provider: "claude",
      source: "chat",
      status: "running",
      title: "t",
      prompt: "first",
      createdLabel: "now",
      updatedLabel: "running",
      nativeSessionId,
      ...overrides,
    },
  };
}

/** One turn of the chat; `started` waits until its prompt reached Claude. */
function turn({ cwd, session }, prompt, { profile = native, ...choices } = {}) {
  const events = [];
  const prompts = calls.at(-1)?.prompts.length ?? 0;
  const processes = calls.length;
  const finished = runClaudeWorkspaceSession(
    cwd,
    { ...session, ...choices, input: { id: randomUUID(), prompt } },
    profile,
    async (label, detail, level) => events.push({ label, detail, level }),
    async () => {},
    () => {},
  );
  const started = () =>
    until(
      () =>
        calls.length > processes
          ? calls.at(-1).prompts.length > 0
          : (calls.at(-1)?.prompts.length ?? 0) > prompts,
      "the turn never reached the agent",
    );
  return { events, finished, started };
}

async function until(done, message) {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 5000) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const steer = (session, text, choices) =>
  steerActiveSessionOnce(session.id, randomUUID(), text, [], undefined, {
    choices,
  });
const notices = (events) =>
  events.filter(({ label }) => label === "Notice").map(({ detail }) => detail);
const reused = (events) =>
  events.some(({ label }) => label === "Reused active Claude Agent SDK");

test("a steered message's model and effort apply before it, and the next turn keeps the process", async () => {
  const it = chat({ model: "opus", claudeEffort: "high" });
  const first = turn(it, openTurn);
  await first.started();
  const chosen = { model: "claude-opus-5-5", claudeEffort: "low" };
  await steer(it.session, "switched", chosen);
  await first.finished;
  const [call] = calls;
  assert.deepEqual(
    call.log.map(([name]) => name),
    ["prompt", "setModel", "applyFlagSettings", "applyFlagSettings", "prompt"],
  );
  assert.equal(call.log[1][1], "claude-opus-5-5");
  assert.equal(call.log[2][1].env.ANTHROPIC_MODEL, "claude-opus-5-5");
  assert.deepEqual(call.log[3][1], { effortLevel: "low" });
  assert.match(call.log[4][1], /switched/);
  assert.deepEqual(notices(first.events), []);

  // The session keeps the choices: its next turn is this process's own.
  const second = turn(it, "next", chosen);
  await second.finished;
  assert.ok(reused(second.events));
  assert.equal(calls.length, 1);
  assert.equal(call.log.length, 6, "nothing to change again");

  // Back to the first choices: the process no longer runs with those.
  const third = turn(it, "back");
  await third.finished;
  assert.ok(!reused(third.events));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.model, "opus");
});

test("a model newer than Claude Code is switched to by its own name", async () => {
  const it = chat({ model: "claude-haiku-5-5" });
  const first = turn(it, openTurn);
  await first.started();
  await steer(it.session, "switched", { model: "claude-opus-5-6" });
  await first.finished;
  assert.deepEqual(
    calls[0].log.filter(([name]) => name === "setModel"),
    [["setModel", "claude-opus-5-6"]],
  );
  assert.deepEqual(notices(first.events), []);
});

test("the new model's context window replaces the old one's", async (t) => {
  // An endpoint: the window the person set for the model.
  const server = createServer((_request, response) => response.end("{}"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const profile = {
    id: "relay",
    runtime: "claude",
    label: "Relay",
    connectionType: "anthropic_compatible",
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    apiKey: "relay-credential-for-tests",
    contextWindows: {
      "claude-opus-4-8": 500_000,
      big: 1_000_000,
      small: 128_000,
    },
  };
  // A known model's smaller window caps its compaction; the cap ends with it.
  const capped = chat({ model: "claude-opus-4-8" });
  const first = turn(capped, openTurn, { profile });
  await first.started();
  await steer(capped.session, "bigger", { model: "big" });
  await first.finished;
  let env = calls[0].log[2][1].env;
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1000000");
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "0");

  const relay = chat({ model: "big" });
  calls.length = 0;
  const second = turn(relay, openTurn, { profile });
  await second.started();
  await steer(relay.session, "smaller", { model: "small" });
  await second.finished;
  env = calls[0].log[2][1].env;
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "128000");
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "small");
  assert.ok(
    !JSON.stringify(calls[0].log).includes(profile.apiKey),
    "no credential in the settings",
  );
  const next = turn(relay, "next", { profile, model: "small" });
  await next.finished;
  assert.ok(reused(next.events));
});

test("a choice Claude refuses keeps the message, says what waits, and starts the next process", async () => {
  const it = chat({ model: "opus", claudePermissionMode: "acceptEdits" });
  controls.refuse = {
    setModel: "Model 'claude-nope' not found",
    setPermissionMode: "the session was not launched with it",
  };
  const first = turn(it, openTurn);
  await first.started();
  const chosen = {
    model: "claude-nope",
    claudePermissionMode: "bypassPermissions",
    claudeEffort: "low",
  };
  await steer(it.session, "still delivered", chosen);
  await first.finished;
  assert.match(calls[0].prompts.at(-1), /still delivered/);
  await until(() => notices(first.events).length > 0, "no notice");
  const [notice] = notices(first.events);
  assert.match(notice, /^Not applied to this turn: /);
  assert.match(notice, /model opus → claude-nope \(Model 'claude-nope' not/);
  assert.match(notice, /permission mode acceptEdits → bypassPermissions/);
  assert.doesNotMatch(notice, /effort/, "the effort was taken");

  // A later message changes only what it names.
  controls.refuse = {};
  const again = turn(it, "next", chosen);
  await again.finished;
  assert.ok(!reused(again.events));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.model, "claude-nope");
  assert.equal(calls[1].options.permissionMode, "bypassPermissions");
});

test("a window the CLI does not take puts the old model back", async () => {
  const it = chat({ model: "claude-opus-5-6" });
  controls.refuse = { applyFlagSettings: "flag settings refused" };
  const first = turn(it, openTurn);
  await first.started();
  await steer(it.session, "smaller", { model: "claude-haiku-4-5" });
  await first.finished;
  assert.deepEqual(
    calls[0].log.filter(([name]) => name === "setModel"),
    [
      ["setModel", "claude-haiku-4-5"],
      ["setModel", "claude-opus-5-6"],
    ],
  );
  await until(() => notices(first.events).length > 0, "no notice");
  assert.match(notices(first.events)[0], /flag settings refused/);
});

test("a message to a process still at work of its own brings its choices to it", async () => {
  const it = chat({ model: "opus" });
  await turn(it, "first").finished;
  const [runtime] = [...activeClaudeRuntimes.values()].filter(
    ({ foundrySessionId }) => foundrySessionId === it.session.id,
  );
  const { hasRunning } = runtime.background;
  runtime.background.hasRunning = () => true;
  const chosen = { model: "claude-opus-5-5" };
  try {
    const second = turn(it, "switched", chosen);
    await second.finished;
    assert.equal(calls.length, 1, "its work goes on in the same process");
    assert.deepEqual(
      calls[0].log.map(([name]) => name),
      ["prompt", "setModel", "applyFlagSettings", "prompt"],
    );
    assert.deepEqual(notices(second.events), [], "nothing waits");

    controls.refuse = { setModel: "not now" };
    const third = turn(it, "refused", { model: "claude-other" });
    await third.finished;
    assert.equal(calls.length, 1);
    assert.match(
      notices(third.events)[0],
      /Not applied yet: model claude-opus-5-5 → claude-other \(not now\)/,
    );
  } finally {
    runtime.background.hasRunning = hasRunning;
  }
  const last = turn(it, "after", { model: "claude-other" });
  await last.finished;
  assert.ok(!reused(last.events));
  assert.equal(calls[1].options.model, "claude-other");
});

test("an Antigravity turn names only the choices it does not run with", () => {
  const profile = { model: "gemini-4-neon", antigravityEffort: "high" };
  const waiting = (choices, session = {}) =>
    antigravityWaitingChoices(session, profile, choices);
  // What the composer names is what the turn has by default.
  assert.deepEqual(
    waiting({
      model: "gemini-4-neon",
      antigravityEffort: "high",
      antigravityPermissionMode: "bypassPermissions",
    }),
    [],
  );
  assert.deepEqual(
    waiting(
      { model: "gemini-4-carbon", antigravityPermissionMode: "plan" },
      { antigravityPermissionMode: "auto" },
    ),
    ["model gemini-4-neon → gemini-4-carbon", "permission mode auto → plan"],
  );
});

test("the server's steer carries its choices to the turn", async () => {
  const taken = [];
  const unregister = registerActiveSessionSteerTarget("sess_wire", {
    provider: "claude",
    steer: async (message, _files, _id, _sender, options) =>
      taken.push([message, options]),
  });
  const dispatch = new DaemonDispatch();
  registerSessionHandlers(dispatch);
  const sent = [];
  const choices = { model: "claude-opus-5-5", claudeEffort: "low" };
  await dispatch.dispatch(
    {
      id: "steer1",
      type: "steer_session",
      payload: { sessionId: "sess_wire", message: "switched", choices },
    },
    { socket: { readyState: 1, send: (data) => sent.push(JSON.parse(data)) } },
  );
  await until(() => sent.length > 0, "the steer was not answered");
  unregister();
  assert.equal(sent[0].payload.error, undefined);
  assert.deepEqual(taken, [["switched", { choices }]]);
});

const codexChat = {
  id: "sess_codex",
  workspaceId: "ws",
  provider: "codex",
  source: "chat",
  model: "gpt-a",
  codexReasoningEffort: "high",
};
const codexLogin = {
  id: "codex_local",
  runtime: "codex",
  connectionType: "local_login",
};

function codexThread(updateLaterTurns) {
  const entry = {
    key: "as-started",
    lastUsed: 0,
    nativeSessionId: "native",
    thread: { run: async () => {}, updateLaterTurns },
  };
  activeCodexThreads.set(entry.key, entry);
  return entry;
}

test("a Codex turn keeps its settings: the choices wait, and the thread's later turns have them", async (t) => {
  const updates = [];
  const entry = codexThread(async (settings) => updates.push(settings));
  t.after(() => activeCodexThreads.clear());
  const choices = new CodexTurnChoices(codexChat, codexLogin, entry);
  assert.deepEqual(
    await choices.take({
      model: "gpt-b",
      codexReasoningEffort: "low",
      codexSpeed: "fast",
      codexSandboxMode: "read-only",
      codexApprovalPolicy: "on-request",
    }),
    [
      "model gpt-a → gpt-b",
      "effort high → low",
      "speed default → fast",
      "sandbox danger-full-access → read-only",
      "approvals never → on-request",
    ],
  );
  assert.deepEqual(updates, [
    { model: "gpt-b", modelReasoningEffort: "low", modelSpeed: "fast" },
  ]);
  // A turn set up as this one was must not find the changed thread.
  assert.equal(activeCodexThreads.has("as-started"), false);
  assert.equal(activeCodexThreads.get(entry.key), entry);

  // A later message names only what it changes.
  assert.deepEqual(await choices.take({ codexReasoningEffort: "medium" }), [
    "effort low → medium",
  ]);
  assert.deepEqual(updates[1], { modelReasoningEffort: "medium" });

  // Codex's policy is on-request for both; who reviews is what changes.
  assert.deepEqual(await choices.take({ codexApprovalPolicy: "auto-review" }), [
    "approvals on-request → auto-review",
  ]);
});

test("a thread that refuses its settings, or a smaller endpoint window, leaves them to Foundry's next turn", async (t) => {
  t.after(() => activeCodexThreads.clear());
  const refusing = codexThread(async () => {
    throw new Error("unknown method thread/settings/update");
  });
  assert.deepEqual(
    await new CodexTurnChoices(codexChat, codexLogin, refusing).take({
      codexReasoningEffort: "low",
    }),
    ["effort high → low"],
  );
  assert.equal(activeCodexThreads.get("as-started"), refusing);

  // Codex caps a model it knows; an endpoint's it does not.
  const updates = [];
  const entry = codexThread(async (settings) => updates.push(settings));
  const relay = {
    ...codexLogin,
    id: "relay",
    connectionType: "openai_compatible",
    baseUrl: "http://127.0.0.1:9",
    contextWindows: { small: 128_000, big: 2_000_000 },
    contextWindow: { model: "gpt-a", tokens: 1_000_000, source: "setting" },
  };
  const choices = new CodexTurnChoices(codexChat, relay, entry);
  assert.deepEqual(
    await choices.take({ model: "small", codexReasoningEffort: "low" }),
    ["model gpt-a → small", "effort high → low"],
  );
  assert.deepEqual(await choices.take({ model: "big" }), ["model small → big"]);
  assert.deepEqual(updates, [
    { modelReasoningEffort: "low" },
    { model: "big" },
  ]);
});

test("a Codex turn takes the choices before the message and names what waits", async () => {
  const order = [];
  const emitted = [];
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await ended;
      })(),
    }),
    steer: async () => order.push("message"),
  };
  const state = {
    emit: async (label, detail) => emitted.push([label, detail]),
    eventsPath: join(root, "events.jsonl"),
    files: { recordToolWrite: async () => {} },
    thread: {},
    choices: {
      take: async (choices) => {
        order.push(choices);
        return ["sandbox a → b"];
      },
    },
    context: { follow: async () => {}, found: false },
    reportNativeSessionId: () => {},
    finalResult: "",
  };
  const running = runCodexStreamedTurn(state, thread, "go", "sess_codex_turn");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await steer({ id: "sess_codex_turn" }, "hello", { model: "gpt-b" });
  assert.deepEqual(order, [{ model: "gpt-b" }, "message"]);
  assert.deepEqual(
    emitted.filter(([label]) => label === "Notice"),
    [
      [
        "Notice",
        "Not applied to this turn: sandbox a → b. The next turn starts with them.",
      ],
    ],
  );
  end();
  await running.catch(() => {});
});
