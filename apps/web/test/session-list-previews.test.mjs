// CHAT-31 lists: a session list row carries a prompt preview
// (`input.promptTruncated`); what shows the whole prompt reads it from the
// session itself, and readers of one session's state read only what they use.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { installScopedDom, mockJsonFetch } from "./harness/dom.mjs";

const { chatMessagesForThread } =
  await import("../src/features/chat/thread/chat-model.ts");
const { mergeLoadedAgentSession } =
  await import("../src/lib/agent-session-events.ts");
const { assistantLines } =
  await import("../src/features/personal-agent/assistant-model.ts");

const whole = `${"long request ".repeat(300)}end`;
const preview = whole.slice(0, 2000);

function listRow(extra = {}) {
  return {
    id: "sess_a",
    workspaceId: "ws_1",
    status: "completed",
    source: "chat",
    startedAt: "2026-12-12T08:00:00.000Z",
    title: "Long one",
    prompt: "",
    input: { id: "in_1", prompt: preview, promptTruncated: true },
    ...extra,
  };
}

const userTexts = (session) =>
  chatMessagesForThread({ id: "sess_a", title: "t", sessions: [session] })
    .filter((message) => message.role === "user")
    .map((message) => message.text);

test("a list row with a cut prompt shows no first message until the session's own read brings it", () => {
  assert.deepEqual(userTexts(listRow()), []);
  const read = listRow({
    input: { id: "in_1", prompt: whole },
    events: [],
  });
  assert.deepEqual(userTexts(read), [whole]);
});

test("a prompt that fits shows from the list row as before", () => {
  assert.deepEqual(
    userTexts(listRow({ input: { id: "in_1", prompt: "Fix it" } })),
    ["Fix it"],
  );
});

test("a list read does not cut a prompt already held whole", () => {
  const held = listRow({ input: { id: "in_1", prompt: whole } });
  const merged = mergeLoadedAgentSession(held, listRow());
  assert.equal(merged.input.prompt, whole);
  assert.equal(merged.input.promptTruncated, undefined);
  assert.deepEqual(userTexts(merged), [whole]);

  const withDetails = { ...held, events: [], response: "done" };
  const again = mergeLoadedAgentSession(withDetails, listRow());
  assert.equal(again.input.prompt, whole);
  assert.equal(again.events, withDetails.events);
});

test("a list row replaces a prompt of another input, and the preview is kept where nothing is held", () => {
  const other = listRow({ input: { id: "in_0", prompt: "earlier" } });
  assert.equal(mergeLoadedAgentSession(other, listRow()).input.prompt, preview);
  assert.equal(
    mergeLoadedAgentSession(undefined, listRow()).input.promptTruncated,
    true,
  );
});

test("the assistant's home does not show a cut prompt as the person's message", () => {
  assert.deepEqual(
    assistantLines([listRow({ events: [] })]).filter(
      (line) => line.role === "person",
    ),
    [],
  );
  const lines = assistantLines([
    listRow({ input: { id: "in_1", prompt: "Plan my week" }, events: [] }),
  ]);
  assert.deepEqual(
    lines.filter((line) => line.role === "person").map((line) => line.text),
    ["Plan my week"],
  );
});

test("a chat opened by link is looked up with the summary read, and an archive blocker is checked with it", async (t) => {
  const reads = [];
  const dom = await installScopedDom(t);
  const fetch = mockJsonFetch((method, url) => {
    reads.push(`${url.pathname}${url.search}`);
    return { id: "sess_a", workspaceId: "ws_1", status: "completed" };
  });
  t.after(() => fetch.restore());
  const { useLinkedChatSession } =
    await import("../src/features/chat/session/use-linked-chat-session.ts");
  let linked;
  function Probe() {
    linked = useLinkedChatSession({
      id: "sess_a",
      listed: false,
      ready: true,
      workspaceId: "ws_1",
    }).linked;
    return null;
  }
  await dom.mount(createElement(Probe));
  await dom.act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(linked.state, "found");
  assert.deepEqual(reads, ["/api/agent-sessions/sess_a?events=none"]);

  reads.length = 0;
  const { checkArchiveBlockerResolution } =
    await import("../src/features/chat/archive/chat-archive-controls.ts");
  const receipt = await checkArchiveBlockerResolution(
    { id: "sess_a", action: "stop_session" },
    { state: "pending" },
  );
  assert.equal(receipt.state, "verified");
  assert.deepEqual(reads, ["/api/agent-sessions/sess_a?events=none"]);
});

test("the operations list and the assistant's sessions are asked for as list views", async (t) => {
  const reads = [];
  await installScopedDom(t);
  const fetch = mockJsonFetch((method, url) => {
    reads.push(`${url.pathname}${url.search}`);
    return [];
  });
  t.after(() => fetch.restore());
  const { listPersonalAgentOperations, listPersonalAgentSessions } =
    await import("../src/api/personal-agent.ts");
  await listPersonalAgentOperations("pa_1");
  await listPersonalAgentSessions("ws_home", true);
  assert.match(reads[0], /\/operations\?view=list$/);
  assert.match(reads[1], /^\/api\/agent-sessions\?/);
  assert.match(reads[1], /view=list/);
  assert.match(reads[1], /archived=include/);
});
