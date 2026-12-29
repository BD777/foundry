import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register("./bundler-resolve.mjs", import.meta.url);
const { chatMessagesForThread } =
  await import("../src/features/chat/thread/chat-model.ts");
const { isSessionLive, isSessionWorking } =
  await import("../src/lib/session-status.ts");
const { assistantWorking } =
  await import("../src/features/personal-agent/assistant-model.ts");

const { mergeLoadedAgentSession } =
  await import("../src/lib/agent-session-events.ts");
const { sessionProjections } =
  await import("../src/app/projections/sessions.ts");
const { renderToStaticMarkup } = await import("react-dom/server");
const { createElement } = await import("react");
const { ChatWorkCountNote } =
  await import("../src/features/chat/thread/chat-thread-notices.tsx");
const { i18n } = await import("../src/i18n/index.ts");

const at = (second) =>
  new Date(Date.UTC(2026, 11, 29, 8, 0, second)).toISOString();
const event = (id, second, label, detail, message) => ({
  id,
  at: at(second),
  label,
  detail,
  level: "info",
  sessionId: "s",
  ...(message ? { message } : {}),
});
// A session another one created: it answered, and a watch it started keeps
// its turn open.
const session = (fields) => ({
  id: "s",
  provider: "claude",
  source: "agent",
  status: "running",
  prompt: "Watch the tickets",
  startedAt: at(0),
  events: [
    event("evt_in", 1, "User message", "", {
      id: "in",
      kind: "user",
      text: "Watch the tickets",
    }),
    event("req", 2, "Requesting model", "Claude is generating a response."),
    event("answer", 3, "Response stream", "Two tickets need you."),
    event("wait", 4, "Waiting for background tasks", "1 background task(s)"),
    event("sub", 5, "Subtask running", "Reading the ticket"),
  ],
  ...fields,
});
const messages = (value) =>
  chatMessagesForThread({ id: "t", sessions: [value] });

test("a turn that only waits for background work reads as answered", () => {
  const waiting = session({ backgroundWaitSince: at(4) });
  assert.equal(isSessionLive(waiting), true);
  assert.equal(isSessionWorking(waiting), false);
  assert.equal(assistantWorking([waiting]), false);
  const shown = messages(waiting);
  assert.equal(shown.at(-1).text, "Two tickets need you.");
  assert.deepEqual(
    shown.filter((message) => message.streaming),
    [],
  );
  assert.ok(
    !JSON.stringify(shown).includes("Waiting for background tasks"),
    "the wait is the panel's to show, not a step",
  );
});

test("it works again once a message reached it", () => {
  const steered = session({});
  steered.events.push(
    event("steer", 6, "Steered into active turn", "And the third?", {
      id: "steer_1",
      kind: "user",
      text: "And the third?",
    }),
  );
  assert.equal(isSessionWorking(steered), true);
  assert.equal(messages(steered).at(-1).streaming, true);
});

test("a page that showed the wait shows the agent working again when it goes on", () => {
  const shown = session({
    workspaceId: "ws",
    backgroundWaitSince: at(4),
    answerRevision: "s:4",
  });
  // The server's session leaves the field out once the wait is over, and
  // brings no transcript: what it leaves out is over here too.
  const { events: _events, ...summary } = session({ workspaceId: "ws" });
  assert.equal(isSessionWorking(mergeLoadedAgentSession(shown, summary)), true);
  const data = { workspace: { id: "ws" }, agentSessions: [shown] };
  const [updated] = sessionProjections.agent_session_native_session_id.apply(
    data,
    [summary],
  ).agentSessions;
  assert.equal(isSessionWorking(updated), true);
  assert.equal(updated.events.length, shown.events.length);

  // A page that missed that update learns it from the agent's next step, not
  // from what its subagents or its background work report.
  const after = (...events) =>
    sessionProjections.agent_session_event.apply(data, events).agentSessions[0];
  assert.equal(
    isSessionWorking(after(event("sub_2", 7, "Subtask completed", "done"))),
    false,
  );
  assert.equal(
    isSessionWorking(after(event("req_2", 8, "Requesting model", ""))),
    true,
  );
});

test("the line above the input counts the background tasks that go on", () => {
  const note = (counts) =>
    renderToStaticMarkup(
      createElement(ChatWorkCountNote, { onOpen() {}, ...counts }),
    );
  const two = i18n.t("chat:work.taskCount", { count: 2 });
  assert.ok(note({ timers: 0, agents: 0, tasks: 2 }).includes(two));
  assert.ok(
    note({ timers: 0, agents: 1, tasks: 2 }).includes(
      `${i18n.t("chat:work.agentCount", { count: 1 })} · ${two}`,
    ),
  );
  assert.equal(note({ timers: 0, agents: 0, tasks: 0 }), "");
});
