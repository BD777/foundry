import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  agentQuestionNoAnswerText,
  agentQuestionReplyText,
} from "@bd777/foundry-protocol";

// The runtime's config home is a scratch folder, set before modules read it.
const root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-steer-")));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
const cli = join(root, "agent-cli");
writeFileSync(cli, "#!/bin/sh\necho 0.0.0-test\n", { mode: 0o755 });
process.env.FOUNDRY_CLAUDE_BIN = cli;
test.after(() => rmSync(root, { recursive: true, force: true }));

register("./fixtures/fake-steer-sdk-hooks.mjs", import.meta.url);
const { received, receivedMessages } =
  await import("./fixtures/fake-steer-sdk.mjs");
const { closeAllActiveRuntimes } =
  await import("../dist/session/runner/active-runtimes.js");
const { runClaudeWorkspaceSession } =
  await import("../dist/session/runner/claude-turn.js");
const { noteSessionInput, steerActiveSession, steerActiveSessionOnce } =
  await import("../dist/session/session-helpers.js");
const { sessionPrompt, userMessageText } =
  await import("../dist/session/session-prompt.js");
const { activeClaudeRuntimes } =
  await import("../dist/session/session-state.js");
test.after(() => closeAllActiveRuntimes());

const image = {
  id: "att_green",
  name: "green.png",
  path: "/ws/.foundry/attachments/green.png",
  mimeType: "image/png",
  size: 326,
  kind: "image",
};

function chatSession() {
  const id = `sess_${randomUUID()}`;
  return {
    id,
    threadId: id,
    workspaceId: "ws",
    agentId: "agent",
    deviceId: "dev",
    provider: "claude",
    source: "chat",
    status: "running",
    title: "t",
    prompt: "Run the long task",
    createdLabel: "now",
    updatedLabel: "running",
    input: { id: randomUUID(), prompt: "Run the long task" },
  };
}

const profile = { id: "claude_local", runtime: "claude", label: "Claude" };

/** Starts a turn that stays open until something is steered into it. */
async function openTurn(
  session = chatSession(),
  { cwd, runtime, rejectReceipt = false, managedSkills } = {},
) {
  cwd ??= join(root, `ws-${randomUUID()}`);
  mkdirSync(cwd, { recursive: true });
  const events = [];
  received.length = 0;
  const finished = runClaudeWorkspaceSession(
    cwd,
    session,
    runtime ?? profile,
    async (label, detail, level, metadata, message, eventId) => {
      if (rejectReceipt && label === "Steered into active turn")
        throw new Error("receipt disk unavailable");
      events.push({ label, detail, message, eventId });
    },
    async () => {},
    () => {},
    managedSkills,
  );
  for (let waited = 0; received.length === 0; waited += 10) {
    if (waited > 5000) throw new Error("the turn never reached the agent");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { session, events, finished };
}

test("a steered message carries its image the way a sent message does", async () => {
  const { session, events, finished } = await openTurn();
  await steerActiveSession(session.id, "What color is this image?", [image]);
  await finished;

  const sent = sessionPrompt({
    ...session,
    input: {
      id: randomUUID(),
      prompt: "What color is this image?",
      attachments: [image],
    },
  });
  assert.equal(received[1], sent);
  assert.match(
    received[1],
    /<image name="green\.png" path="\/ws\/\.foundry\/attachments\/green\.png"><\/image>/,
  );
  assert.match(received[1], /What color is this image\?$/);

  // The transcript shows the message with its image.
  const steered = events.find(
    (event) => event.label === "Steered into active turn",
  );
  assert.equal(steered.detail, "What color is this image?");
  assert.equal(steered.message.kind, "user");
  assert.equal(steered.message.text, "What color is this image?");
  assert.deepEqual(steered.message.attachments, [image]);
  assert.match(steered.message.id, /^steer_/);
});

test("an image steers in without text; an empty steer is refused", async () => {
  const { session, events, finished } = await openTurn();
  await assert.rejects(
    steerActiveSession(session.id, "  ", []),
    /Steer message is required/,
  );
  await steerActiveSession(session.id, "", [image]);
  await finished;

  assert.equal(received[1], userMessageText("", [image]));
  assert.match(received[1], /<image name="green\.png"/);
  const steered = events.filter(
    (event) => event.label === "Steered into active turn",
  );
  assert.equal(steered.length, 1);
  assert.deepEqual(steered[0].message.attachments, [image]);
});

test("a steer the server sends again is applied once, under its message's id", async () => {
  const { session, events, finished } = await openTurn();
  const id = randomUUID();
  // The server's wait ran out, and it sent the steer again.
  await Promise.all([
    steerActiveSessionOnce(session.id, id, "Also check mobile", []),
    steerActiveSessionOnce(session.id, id, "Also check mobile", []),
  ]);
  await finished;
  // Even once the turn ended, a repeat is answered as applied.
  await steerActiveSessionOnce(session.id, id, "Also check mobile", []);

  assert.deepEqual(received.slice(1), ["Also check mobile"]);
  const steered = events.filter(
    (event) => event.label === "Steered into active turn",
  );
  assert.equal(steered.length, 1);
  // Named like a sent message's input event, so the server can tell.
  assert.equal(steered[0].eventId, `evt_${id}`);
});

test("a refused steer with an id can be sent again", async () => {
  const session = chatSession();
  const id = randomUUID();
  // The turn has not started yet: refused, and not remembered as applied.
  await assert.rejects(
    steerActiveSessionOnce(session.id, id, "hello", []),
    /not accepting active steer input/,
  );
  const { finished } = await openTurn(session);
  await steerActiveSessionOnce(session.id, id, "hello", []);
  await finished;
  assert.deepEqual(received.slice(1), ["hello"]);
});

test("a late steer of a message the session took as an input of its own does not reach the agent", async () => {
  const session = chatSession();
  const id = randomUUID();
  // The server stopped waiting for the steer, and the person sent the
  // message again: it was dispatched as this input.
  session.input = { id, prompt: "Also check mobile" };
  noteSessionInput(session.id, id);
  const { events, finished } = await openTurn(session);
  await steerActiveSessionOnce(session.id, id, "Also check mobile", []);
  await steerActiveSession(session.id, "Something else", []);
  await finished;
  assert.deepEqual(received.slice(1), ["Something else"]);
  assert.equal(
    events.filter((event) => event.label === "Steered into active turn").length,
    1,
  );
});

test("configuration changes wait for a live owner while steering still reaches that owner", async () => {
  const session = chatSession();
  const cwd = join(root, `ws-${randomUUID()}`);
  const first = await openTurn(session, { cwd });
  const [earlier] = [...activeClaudeRuntimes.values()].filter(
    (runtime) => runtime.foundrySessionId === session.id,
  );
  assert.ok(earlier, "the first process is registered");
  await assert.rejects(
    runClaudeWorkspaceSession(
      cwd,
      {
        ...session,
        nativeSessionId: "steer-session",
        input: { id: randomUUID(), prompt: "changed configuration" },
      },
      { ...profile, model: "opus" },
      async () => {},
      async () => {},
      () => {},
    ),
    /still working/,
  );
  assert.equal(earlier.closed, false);
  await steerActiveSession(session.id, "Finish current work", []);
  assert.equal((await first.finished).response, "green");

  // After the old turn finishes, another model can safely resume its thread.
  const second = await openTurn(
    {
      ...session,
      nativeSessionId: "steer-session",
      input: { id: randomUUID(), prompt: "Run the long task" },
    },
    { cwd, runtime: { ...profile, model: "opus" } },
  );
  const writers = [...activeClaudeRuntimes.values()].filter(
    (runtime) => runtime.foundrySessionId === session.id,
  );
  assert.equal(writers.length, 1, "one process serves the session");
  assert.notEqual(writers[0], earlier);
  assert.notEqual(writers[0].key, earlier.key);
  assert.equal(earlier.closed, true);
  assert.equal(writers[0].closed, false);

  await steerActiveSession(session.id, "Go on", []);
  const result = await second.finished;
  assert.equal(result.response, "green");
  assert.deepEqual(received, [received[0], "Go on"]);
  assert.equal(activeClaudeRuntimes.get(writers[0].key), writers[0]);
});

test("inter-session inputs and Claude steers name the authenticated sender without changing transcript text", async () => {
  const { session, events, finished } = await openTurn();
  const sender = "sess_other_agent";
  const text = "Release the compute lease when finished.";
  await steerActiveSessionOnce(session.id, randomUUID(), text, [], sender);
  await finished;
  const prompt = sessionPrompt({
    ...session,
    input: { id: "next", prompt: text, sentBySessionId: sender },
  });
  assert.equal(received[1], prompt);
  assert.equal(prompt, `Message from session "${sender}":\n\n${text}`);
  assert.equal(
    events.find((event) => event.label === "Steered into active turn").detail,
    text,
  );
  assert.equal(userMessageText(text), text);
});

test("only a relayed Claude steer is marked as not typed by the person", async () => {
  const steer = async (sender) => {
    const { session, finished } = await openTurn();
    await steerActiveSessionOnce(session.id, randomUUID(), "Go on", [], sender);
    await finished;
    return receivedMessages.at(-1);
  };
  assert.equal((await steer("sess_other_agent")).isSynthetic, true);
  assert.equal("isSynthetic" in (await steer()), false);
});

test("Codex active steer carries sender identity and preserves image input and transcript", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  let receivedInput;
  const events = [];
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    steer: async (input) => {
      receivedInput = input;
    },
  };
  const running = runCodexStreamedTurn(
    { emit: async (...args) => events.push(args) },
    thread,
    "initial",
    id,
  );
  try {
    await steerActiveSessionOnce(
      id,
      "source-steer",
      "Please inspect",
      [image],
      "sess_sender",
    );
    assert.equal(
      receivedInput[0].text,
      userMessageText("Please inspect", [image], "sess_sender"),
    );
    assert.deepEqual(receivedInput[1], {
      type: "local_image",
      path: image.path,
    });
    assert.equal(events[0][4].text, "Please inspect");
  } finally {
    finish();
    await running;
  }
});

test("a Codex steer from the session that created it answers a question as the envelope, unprefixed", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const received = [];
  const asked = [];
  const answer = agentQuestionReplyText(
    "msg_question",
    [{ title: "Which greeting?" }],
    ["Bonjour"],
  );
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    answerQuestion: (message) => {
      asked.push(message);
      return false;
    },
    steer: async (input) => {
      received.push(input[0].text);
    },
  };
  const running = runCodexStreamedTurn(
    { emit: async () => {} },
    thread,
    "initial",
    id,
  );
  try {
    await steerActiveSessionOnce(
      id,
      "answer-steer",
      answer,
      [],
      "sess_creator",
    );
    await steerActiveSessionOnce(
      id,
      "plain-steer",
      "Also check tests",
      [],
      "sess_creator",
    );
    assert.deepEqual(asked, [answer]);
    assert.equal(received[0].trim(), answer.trim());
    assert.equal(
      received[1],
      userMessageText("Also check tests", [], "sess_creator"),
    );
  } finally {
    finish();
    await running;
  }
});

test("an answer no open question takes enters the turn at once, even as a boundary steer", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const received = [];
  // A Codex async question is no prompt the turn waits on: nothing takes its answer.
  const answer = agentQuestionReplyText(
    "call_async",
    [{ title: "Which file?" }],
    ["b.txt"],
  );
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    answerQuestion: () => false,
    steer: async (input) => {
      received.push(input[0].text);
    },
  };
  const running = runCodexStreamedTurn(
    { emit: async () => {} },
    thread,
    "initial",
    id,
  );
  try {
    await steerActiveSessionOnce(id, "answer-steer", answer, [], "", {
      delivery: "boundary",
      boundaryLimitMs: 60_000,
    });
    assert.equal(
      received.length,
      1,
      "the answer waits for a tool boundary the turn may never reach",
    );
    assert.equal(received[0].trim(), answer.trim());
  } finally {
    finish();
    await running;
  }
});

test("a no-answer reply enters the turn at once, even as a boundary steer, so its reason is read", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const received = [];
  const reply = agentQuestionNoAnswerText(
    "call_async",
    "Which file?",
    "The assistant already resolved it",
  );
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    answerQuestion: () => false,
    steer: async (input) => {
      received.push(input[0].text);
    },
  };
  const running = runCodexStreamedTurn(
    { emit: async () => {} },
    thread,
    "initial",
    id,
  );
  try {
    await steerActiveSessionOnce(id, "reason-steer", reply, [], "", {
      delivery: "boundary",
      boundaryLimitMs: 60_000,
    });
    assert.equal(
      received.length,
      1,
      "the reason waits for a tool boundary the turn may never reach",
    );
    assert.equal(received[0].trim(), reply.trim());
  } finally {
    finish();
    await running;
  }
});

test("a boundary steer the turn ends before it reaches is reported, not dropped", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const notices = [];
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    answerQuestion: () => false,
    steer: async () => {},
  };
  const running = runCodexStreamedTurn(
    {
      emit: async (label, detail) => {
        if (label === "Notice") notices.push(detail);
      },
    },
    thread,
    "initial",
    id,
  );
  await steerActiveSessionOnce(id, "held-steer", "Also check tests", [], "", {
    delivery: "boundary",
    boundaryLimitMs: 60_000,
  });
  finish();
  await running;
  assert.ok(
    notices.some((notice) => notice.includes("held-steer")),
    `no report of the undelivered steer: ${JSON.stringify(notices)}`,
  );
});

test("a Codex steer opening with a selected skill's name reaches the turn as Codex's skill input", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  let receivedInput;
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    steer: async (input) => {
      receivedInput = input;
    },
  };
  const managedSkills = {
    pluginDir: "/plugin",
    skills: [
      { name: "foundry-orchestration", dir: "/skills/foundry-orchestration" },
    ],
  };
  const running = runCodexStreamedTurn(
    { emit: async () => {}, managedSkills },
    thread,
    "initial",
    id,
  );
  try {
    await steerActiveSessionOnce(
      id,
      "source-steer",
      "/foundry-orchestration Please inspect",
      [image],
      "sess_sender",
    );
    assert.deepEqual(receivedInput[0], {
      type: "skill",
      name: "foundry-orchestration",
      path: "/skills/foundry-orchestration/SKILL.md",
    });
    assert.match(receivedInput[1].text, /^Message from session "sess_sender"/);
    assert.match(receivedInput[1].text, /Please inspect$/);
    assert.doesNotMatch(receivedInput[1].text, /foundry-orchestration/);
    assert.equal(receivedInput[2].type, "local_image");
  } finally {
    finish();
    await running;
  }
});

test("a Claude steer opening with a selected skill's name reaches Claude as its plugin command", async () => {
  const managedSkills = {
    pluginDir: "/plugin",
    skills: [
      { name: "foundry-orchestration", dir: "/skills/foundry-orchestration" },
    ],
  };
  const { session, finished } = await openTurn(undefined, { managedSkills });
  await steerActiveSession(session.id, "/foundry-orchestration plan it", []);
  await finished;
  assert.equal(received[1], "/foundry-workspace:foundry-orchestration plan it");
});

test("Codex terminal failure closes its producer and releases its writer before returning", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  for (const cleanupFails of [false, true]) {
    let writerHeld = true;
    const notices = [];
    const thread = {
      runStreamed: async () => ({
        events: (async function* () {
          try {
            yield {
              type: "turn.failed",
              error: { message: "native upstream failed" },
            };
          } finally {
            writerHeld = false;
            if (cleanupFails) throw new Error("cleanup failed");
          }
        })(),
      }),
    };
    await assert.rejects(
      runCodexStreamedTurn(
        {
          emit: async (...event) => {
            notices.push(event);
          },
          eventsPath: join(root, `failed-${cleanupFails}.jsonl`),
          nativeSessionId: "",
          files: { recordToolWrite: async () => {} },
        },
        thread,
        "test",
        `sess_${randomUUID()}`,
      ),
      /native upstream failed/,
    );
    assert.equal(
      writerHeld,
      false,
      "failed turn left its native writer behind",
    );
    assert.equal(
      notices.some(
        (event) => event[0] === "Notice" && event[1].includes("cleanup failed"),
      ),
      cleanupFails,
    );
  }
});

test("Codex cannot report success when closing its producer fails", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        try {
          yield { type: "turn.completed", usage: {} };
        } finally {
          throw new Error("writer release unconfirmed");
        }
      })(),
    }),
  };
  await assert.rejects(
    runCodexStreamedTurn(
      {
        emit: async () => {},
        eventsPath: join(root, "failed-close.jsonl"),
        files: { recordToolWrite: async () => {} },
        context: { read: async () => [], found: false },
      },
      thread,
      "test",
      `sess_${randomUUID()}`,
    ),
    /writer release unconfirmed/,
  );
});

test("accepted Claude steer with a lost receipt cannot enqueue twice", async () => {
  const { session, finished } = await openTurn(undefined, {
    rejectReceipt: true,
  });
  const steerId = randomUUID();
  await assert.rejects(
    steerActiveSessionOnce(session.id, steerId, "one delivery"),
    { name: "ControlOutcomeUnknownError" },
  );
  await assert.rejects(
    steerActiveSessionOnce(session.id, steerId, "one delivery"),
    { name: "ControlOutcomeUnknownError" },
  );
  await finished;
  assert.equal(
    received.filter((text) => text.includes("one delivery")).length,
    1,
  );
});

test("accepted Codex steer with a lost receipt cannot reach native twice", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  let calls = 0;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    steer: async () => {
      calls++;
    },
  };
  const running = runCodexStreamedTurn(
    {
      emit: async () => {
        throw new Error("receipt disk unavailable");
      },
    },
    thread,
    "initial",
    id,
  );
  try {
    await assert.rejects(steerActiveSessionOnce(id, "stable", "one delivery"), {
      name: "ControlOutcomeUnknownError",
    });
    await assert.rejects(steerActiveSessionOnce(id, "stable", "one delivery"), {
      name: "ControlOutcomeUnknownError",
    });
    assert.equal(calls, 1);
  } finally {
    finish();
    await running;
  }
});

test("a role deadline aborts the native Codex producer without a server connection", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  let aborted = false;
  let closed = false;
  const thread = {
    runStreamed: async (_input, { signal }) => ({
      events: (async function* () {
        try {
          await new Promise((_, reject) => {
            // A real native producer owns a process/socket handle. Keep this
            // stand-in alive too, and fail boundedly if the role abort breaks.
            const timeout = setTimeout(
              () =>
                reject(new Error("native stand-in missed its role deadline")),
              1000,
            );
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                clearTimeout(timeout);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        } finally {
          closed = true;
        }
      })(),
    }),
  };
  await assert.rejects(
    runCodexStreamedTurn(
      { emit: async () => {}, ceilingMs: 1 },
      thread,
      "initial",
      `sess_${randomUUID()}`,
    ),
    /ceiling/,
  );
  assert.equal(aborted, true);
  assert.equal(closed, true);
});

test("late exact-input cancellation never stops a later native turn", async () => {
  const control = await import("../dist/session/session-control.js");
  const id = `cancel-${randomUUID()}`;
  let stopped = 0;
  const remove = control.registerActiveSessionCancelTarget(id, {
    provider: "codex",
    inputId: "new-input",
    cancel: () => {
      stopped++;
    },
  });
  try {
    const old = await control.cancelActiveSession(id, "old-input");
    assert.equal(stopped, 0);
    assert.equal(old.stopped, undefined);
    assert.equal(old.pending, true);
    const current = await control.cancelActiveSession(id, "new-input");
    assert.equal(stopped, 1);
    assert.equal(current.pending, true);
    assert.equal(current.stopped, undefined);
    await control.cancelActiveSession(id, "new-input");
    assert.equal(stopped, 1, "native cancel repeated after its acceptance");
  } finally {
    remove();
  }
});
test("a queued cancellation is consumed when its exact target registers", async () => {
  const control = await import("../dist/session/session-control.js");
  const id = `queued-cancel-${randomUUID()}`;
  await control.cancelActiveSession(id, "input-to-stop");
  let stopped = 0;
  const remove = control.registerActiveSessionCancelTarget(id, {
    provider: "claude",
    inputId: "input-to-stop",
    cancel: () => {
      stopped++;
    },
  });
  try {
    assert.equal(stopped, 1);
    await control.cancelActiveSession(id, "input-to-stop");
    assert.equal(stopped, 1);
  } finally {
    remove();
  }
});

test("a leading /skill stays the prompt's first token ahead of what Foundry adds", async () => {
  const { codexManagedInput, claudeManagedPrompt } =
    await import("../dist/skills/skill-invocation.js");
  const managed = {
    skills: [
      {
        name: "foundry-orchestration",
        invocationName: "foundry-orchestration",
      },
    ],
  };
  const fromSession = userMessageText(
    "/foundry-orchestration 合成验证：只回答是否加载",
    [],
    "sess_parent",
  );
  assert.equal(
    fromSession,
    '/foundry-orchestration\n\nMessage from session "sess_parent":\n\n合成验证：只回答是否加载',
  );
  assert.deepEqual(
    codexManagedInput(fromSession, {
      ...managed,
      skills: [{ ...managed.skills[0], dir: "/skills/fo" }],
    }).skill,
    {
      type: "skill",
      name: "foundry-orchestration",
      path: "/skills/fo/SKILL.md",
    },
  );
  assert.match(
    claudeManagedPrompt(fromSession, managed),
    /^\/foundry-workspace:foundry-orchestration\n\nMessage from session/,
  );
  const withImage = userMessageText("/foundry-orchestration 看图", [image]);
  assert.match(withImage, /^\/foundry-orchestration\n\nAttached files/);
  assert.match(withImage, /看图$/);
  // Nothing added in front: the message is unchanged.
  assert.equal(
    userMessageText("/foundry-orchestration 原样"),
    "/foundry-orchestration 原样",
  );
  // An ordinary message keeps its order.
  assert.match(
    userMessageText("你好", [], "sess_parent"),
    /^Message from session/,
  );
});

test("a Claude steer with annotations records them on its transcript message", async () => {
  const { session, events, finished } = await openTurn();
  const annotations = [
    {
      id: "a1",
      selectedText: "Approvals",
      comment: "什么意思？",
      sourceEventId: "evt_answer",
    },
  ];
  const wrapped = "\n# Response annotations:\nwrapper\n\n## My request:\n";
  await steerActiveSession(session.id, wrapped, [], undefined, undefined, {
    annotations,
  });
  await finished;
  const steered = events.find(
    (event) => event.label === "Steered into active turn",
  );
  assert.equal(steered.message.kind, "user");
  assert.deepEqual(steered.message.annotations, annotations);
  assert.equal(steered.message.attachments, undefined);
});
test("two annotation-only Claude steers in one tool round each keep their annotations on their own message", async () => {
  const { session, events, finished } = await openTurn();
  const wrap = (comment) => ({
    annotations: [
      {
        id: `a-${comment}`,
        selectedText: comment,
        comment,
        sourceEventId: "evt_answer",
      },
    ],
  });
  const wrapped = (comment) =>
    `\n# Response annotations:\n${comment}\n\n## My request:\n`;
  await Promise.all([
    steerActiveSessionOnce(
      session.id,
      randomUUID(),
      wrapped("one"),
      [],
      undefined,
      wrap("one"),
    ),
    steerActiveSessionOnce(
      session.id,
      randomUUID(),
      wrapped("two"),
      [],
      undefined,
      wrap("two"),
    ),
  ]);
  await finished;
  const steered = events.filter(
    (event) => event.label === "Steered into active turn",
  );
  assert.equal(steered.length, 2);
  for (const [index, comment] of ["one", "two"].entries()) {
    assert.equal(steered[index].message?.text, wrapped(comment).trim());
    assert.equal(steered[index].message?.annotations?.[0]?.comment, comment);
  }
});

test("two annotation-only Codex steers, immediate or held for a boundary, each keep their annotations on their own message", async () => {
  const { runCodexStreamedTurn } =
    await import("../dist/session/runner/codex-stream.js");
  const id = `sess_${randomUUID()}`;
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const received = [];
  const events = [];
  const thread = {
    runStreamed: async () => ({
      events: (async function* () {
        await gate;
      })(),
    }),
    steer: async (input) => {
      received.push(input);
    },
  };
  const running = runCodexStreamedTurn(
    { emit: async (...args) => events.push(args) },
    thread,
    "initial",
    id,
  );
  const annotate = (comment) => ({
    annotations: [
      {
        id: `a-${comment}`,
        selectedText: comment,
        comment,
        sourceEventId: "evt_answer",
      },
    ],
  });
  const wrapped = (comment) =>
    `\n# Response annotations:\n${comment}\n\n## My request:\n`;
  try {
    await steerActiveSessionOnce(
      id,
      randomUUID(),
      wrapped("immediate"),
      [],
      undefined,
      annotate("immediate"),
    );
    await steerActiveSessionOnce(
      id,
      randomUUID(),
      wrapped("held"),
      [],
      undefined,
      {
        ...annotate("held"),
        delivery: "boundary",
        boundaryLimitMs: 0,
      },
    );
    for (
      let waited = 0;
      events.filter((args) => args[0] === "Steered into active turn").length <
      2;
      waited += 10
    ) {
      if (waited > 5000)
        throw new Error("the held steer never reached the turn");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const steered = events.filter(
      (args) => args[0] === "Steered into active turn",
    );
    for (const [index, comment] of ["immediate", "held"].entries()) {
      assert.equal(steered[index][4].text, wrapped(comment));
      assert.equal(steered[index][4].annotations?.[0]?.comment, comment);
    }
  } finally {
    finish();
    await running;
  }
});
