// A message the person sends on the Assistant home stays visible when the
// server answers it in a new session (idle rollover, DEV-336): the person
// sees their own message where they sent it, also while the new part runs.
import assert from "node:assert/strict";
import { register } from "node:module";
import test, { afterEach } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

register("./bundler-resolve.mjs", import.meta.url);

const window = new Window({ url: "https://foundry.example/assistant" });
for (const [key, value] of Object.entries({
  window,
  document: window.document,
  navigator: window.navigator,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
}))
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });

let stream;
let streamed = 0;
globalThis.EventSource = class {
  constructor() {
    stream = this;
  }
  addEventListener() {}
  close() {}
};
function emit(type, payload) {
  stream.onmessage?.({
    lastEventId: `ep-${++streamed}`,
    data: JSON.stringify({ type, payload }),
  });
}

const workspaceId = "ws_pa";
const earlierAt = "2026-12-09T07:16:05Z";
const text = "@blinklet switch recognition to agy acp";

function homeSession(id, at, prompt, overrides = {}) {
  return {
    id,
    threadId: id,
    workspaceId,
    agentId: "agent_pa",
    deviceId: "dev_mac",
    provider: "antigravity",
    role: "personal_agent",
    source: "chat",
    status: "completed",
    title: prompt,
    createdAt: at,
    startedAt: at,
    lastActivityAt: at,
    input: { id: `in_${id}`, prompt, at },
    events: [
      {
        id: `evt_${id}_in`,
        sessionId: id,
        label: "User message",
        at,
        metadata: { inputSource: { kind: "person" } },
        message: { id: `in_${id}`, kind: "user", text: prompt, at },
      },
    ],
    ...overrides,
  };
}

let sessions;
let inbox;
let breaks;
/** When set, each thread read waits here until released (a slow server). */
let heldLists;

globalThis.fetch = async (url, init = {}) => {
  const target = new URL(String(url), "https://foundry.example");
  const method = (init.method ?? "GET").toUpperCase();
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  if (method === "GET" && target.pathname.endsWith("/home-thread")) {
    // The answer is what the server held when the read reached it.
    const answer = { sessions: [...sessions], earlier: [] };
    if (heldLists) await new Promise((release) => heldLists.push(release));
    return json(answer);
  }
  const one = sessions.find(
    (session) => target.pathname === `/api/agent-sessions/${session.id}`,
  );
  if (method === "GET" && one) return json(one);
  if (method === "GET" && target.pathname.endsWith("/conversation-breaks"))
    return json(breaks);
  if (method === "GET" && target.pathname.endsWith("/inbox"))
    return json(inbox);
  if (method === "POST" && target.pathname.endsWith("/inbox")) {
    const body = JSON.parse(init.body);
    const entry = {
      id: "inbox_1",
      channel: "web",
      messageId: body.messageId,
      text: body.text,
      workspaceRef: body.workspaceRef,
      inputId: "in_sess_b",
      status: "pending",
      revision: 1,
      createdAt: "2026-12-09T15:00:32Z",
      updatedAt: "2026-12-09T15:00:32Z",
    };
    inbox = [entry];
    return json(entry, 202);
  }
  throw new Error(`unexpected ${method} ${target.pathname}`);
};

const { createRoot } = await import("react-dom/client");
const { useAssistantConversation } =
  await import("../src/features/personal-agent/use-assistant-conversation.ts");

const settle = (ticks = 8) =>
  act(async () => {
    for (let index = 0; index < ticks; index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function mountConversation() {
  const view = {};
  function Harness() {
    view.conversation = useAssistantConversation("asst_1", workspaceId);
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  await act(async () => stream.onopen?.());
  await settle();
  view.close = () => act(async () => root.unmount());
  return view;
}

const personLines = (view) =>
  view.conversation.lines
    .filter((line) => line.role === "person")
    .map((line) => line.text);

// What a test leaves held in the live store is dropped: the next test reads
// anew, and no held entry keeps the process alive.
afterEach(async () => {
  (await import("../src/live/index.ts")).liveStore.clear();
  (
    await import("../src/features/personal-agent/assistant-threads.ts")
  ).clearAssistantThreads();
});

test("a message answered in a new part of the conversation stays shown", async () => {
  sessions = [homeSession("sess_a", earlierAt, "earlier question")];
  inbox = [];
  breaks = [];
  const view = await mountConversation();
  try {
    assert.deepEqual(personLines(view), ["earlier question"]);

    await act(async () =>
      view.conversation.send(text, "client_1", [], [], "ws_blinklet"),
    );
    await settle();
    assert.ok(personLines(view).includes(text), "shown while it waits");

    // The server rolls over to a fresh session and hands the message to it.
    const next = homeSession("sess_b", "2026-12-09T15:00:33Z", text, {
      status: "running",
    });
    sessions = [...sessions, next];
    breaks = [{ sessionId: "sess_a", nextSessionId: "sess_b", reason: "idle" }];
    inbox = [
      { ...inbox[0], status: "delivered", sessionId: "sess_b", revision: 2 },
    ];
    emit("agent_session_created", { ...next, events: undefined });
    await settle();
    assert.ok(
      personLines(view).includes(text),
      `shown once the new part started: ${JSON.stringify(personLines(view))}`,
    );
    assert.equal(view.conversation.latestSession?.id, "sess_b");
  } finally {
    await view.close();
  }
});

test("a delivered message stays shown while the list does not have its new session yet", async () => {
  sessions = [homeSession("sess_a", earlierAt, "earlier question")];
  inbox = [];
  breaks = [];
  const view = await mountConversation();
  try {
    await act(async () =>
      view.conversation.send(text, "client_2", [], [], "ws_blinklet"),
    );
    await settle();
    assert.ok(personLines(view).includes(text), "shown while it waits");

    // The inbox already names the new session; the session list read in the
    // same pass (a slow server) does not hold it yet.
    inbox = [
      { ...inbox[0], status: "delivered", sessionId: "sess_b", revision: 2 },
    ];
    await act(async () => view.conversation.retry());
    await settle();
    assert.ok(
      personLines(view).includes(text),
      `still shown before the new part is listed: ${JSON.stringify(personLines(view))}`,
    );
  } finally {
    await view.close();
  }
});

test("sessions announced faster than a slow server answers share one more read", async () => {
  sessions = [homeSession("sess_a", earlierAt, "earlier question")];
  inbox = [];
  breaks = [];
  heldLists = undefined;
  const view = await mountConversation();
  try {
    // A new part starts; the server is slow to answer the read it asks.
    const next = homeSession("sess_b", "2026-12-09T15:00:33Z", text, {
      status: "running",
    });
    sessions = [...sessions, next];
    heldLists = [];
    await act(async () =>
      emit("agent_session_created", { ...next, events: undefined }),
    );
    await settle();
    assert.equal(heldLists.length, 1, "the read waits on the server");

    // Two more parts are announced before it answers: no read starts and
    // none is dropped.
    const third = homeSession("sess_c", "2026-12-09T15:00:40Z", "and this", {
      status: "running",
    });
    sessions = [...sessions, third];
    await act(async () =>
      emit("agent_session_created", { ...third, events: undefined }),
    );
    await act(async () =>
      emit("agent_session_started", { ...third, events: undefined }),
    );
    await settle();
    assert.equal(heldLists.length, 1);

    // The first answer arrives (it holds sess_b), then the one more read.
    heldLists.shift()();
    await settle();
    assert.equal(view.conversation.latestSession?.id, "sess_b");
    assert.ok(personLines(view).includes(text));
    assert.equal(heldLists.length, 1, "one more read for what came meanwhile");
    heldLists.shift()();
    await settle();
    assert.equal(view.conversation.latestSession?.id, "sess_c");
    assert.equal(heldLists.length, 0);
  } finally {
    heldLists = undefined;
    await view.close();
  }
});
