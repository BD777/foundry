import assert from "node:assert/strict";
import { register } from "node:module";
import test, { afterEach } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

register("./bundler-resolve.mjs", import.meta.url);

const window = new Window({ url: "https://foundry.example/items" });
for (const [key, value] of Object.entries({
  window,
  document: window.document,
  navigator: window.navigator,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
}

let source;
let sequence = 0;
globalThis.EventSource = class {
  constructor() {
    source = this;
  }
  addEventListener() {}
  close() {}
};
function emit(type, payload) {
  source.onmessage?.({
    lastEventId: `ep-${++sequence}`,
    data: JSON.stringify({ type, payload }),
  });
}
const { createRoot } = await import("react-dom/client");
const { useAssistantConversation } =
  await import("../src/features/personal-agent/use-assistant-conversation.ts");

const workspaceId = "ws_private_assistant";
const itemId = "item_A";
const assistantId = "asst_work";
const base = Date.now() - 60_000;
const session = (id, offset, status = "completed") => {
  const at = new Date(base + offset).toISOString();
  return {
    id,
    workspaceId,
    role: "personal_agent",
    status,
    startedAt: at,
    lastActivityAt: at,
    input: { id: `input_${id}`, prompt: `Prompt ${id}`, at },
    events: [],
  };
};

async function eventually(assertion) {
  const limit = Date.now() + 6500;
  while (true) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= limit) throw error;
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
  }
}

// What a test leaves held in the live store (and the item conversations the
// tab keeps) is dropped: the next test reads anew, and no held entry keeps
// the process alive.
afterEach(async () => {
  (await import("../src/live/index.ts")).liveStore.clear();
  (
    await import("../src/features/personal-agent/assistant-threads.ts")
  ).clearAssistantThreads();
});

test("home and item scope stay isolated on initial fetch, live events, rollover, resync and inbox actions", async () => {
  // As the server presents them: an item's parts run read-only in the
  // assistant's project, a channel's carry their origin.
  const itemPart = (...args) => ({
    ...session(...args),
    workspaceAccess: "read",
  });
  const stored = new Map(
    [
      session("home", 1),
      itemPart("item_a", 2, "failed"),
      itemPart("item_b", 3),
      { ...session("channel", 4), channelOrigin: { channelId: "mc_team" } },
    ].map((entry) => [entry.id, entry]),
  );
  const scoped = { [itemId]: ["item_a"], item_B: ["item_b"] };
  const saved = (id, sessionId, status) => ({
    id,
    channel: "web",
    status,
    sessionId,
    text: `Queued ${id}`,
    inputId: `input_${sessionId ?? id}`,
    messageId: id,
    revision: 2,
    createdAt: new Date(base).toISOString(),
  });
  const inbox = {
    [itemId]: [saved("failed_a", "item_a", "delivered")],
    item_B: [saved("waiting_b", undefined, "waiting")],
    home: [saved("waiting_home", undefined, "waiting")],
  };
  inbox[itemId][0].resultStatus = "failed";
  let failMembership = false;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "https://foundry.example");
    const method = init.method ?? "GET";
    const scope = url.searchParams.get("itemId");
    const body = init.body ? JSON.parse(init.body) : undefined;
    const json = (value, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    calls.push({ method, path: url.pathname, scope, body, url });
    // An item's conversation is read by the item: its sessions with their
    // latest events, never through the assistant's session list.
    const thread = /\/items\/([^/]+)\/thread$/.exec(url.pathname);
    if (thread)
      return json({
        sessions: (scoped[decodeURIComponent(thread[1])] ?? [])
          .filter((id) => stored.has(id))
          .map((id) => stored.get(id)),
        earlier: [],
      });
    // The home's is read the same way; the server leaves out the items'
    // and channels' parts.
    if (url.pathname.endsWith("/home-thread")) {
      if (failMembership) return json({ error: "Unavailable" }, 503);
      const items = new Set(Object.values(scoped).flat());
      return json({
        sessions: [...stored.values()].filter(
          (entry) => !items.has(entry.id) && entry.id !== "channel",
        ),
        earlier: [],
      });
    }
    if (url.pathname.endsWith("/channels"))
      return json({ channelSessionIds: ["channel"], channels: [] });
    if (url.pathname.endsWith("/conversation-breaks")) {
      return json([
        {
          sessionId: "home",
          nextSessionId: "item_b",
          reason: "assistant",
          note: "Wrong scope",
        },
        { sessionId: "item_a", nextSessionId: "item_a_2", reason: "idle" },
      ]);
    }
    if (url.pathname.endsWith("/inbox") && method === "GET")
      return json(inbox[scope ?? "home"]);
    if (url.pathname.endsWith("/inbox") && method === "POST") {
      const entry = {
        ...saved(body.messageId, undefined, "pending"),
        text: body.text,
      };
      inbox[body.itemId].push(entry);
      return json(entry, 202);
    }
    if (url.pathname.endsWith("/inbox/failed_a/action")) {
      const previous = inbox[itemId][0];
      inbox[itemId][0] = { ...previous, status: "pending", revision: 3 };
      return json(inbox[itemId][0]);
    }
    if (url.pathname.endsWith("/item_a_2/cancel")) {
      stored.set("item_a_2", { ...stored.get("item_a_2"), status: "canceled" });
      return json(stored.get("item_a_2"));
    }
    const id = url.pathname.split("/").at(-1);
    if (stored.has(id)) return json(stored.get(id));
    throw new Error(`Unexpected ${method} ${url}`);
  };

  let home;
  let item;
  function Harness() {
    home = useAssistantConversation(assistantId, workspaceId);
    item = useAssistantConversation(assistantId, workspaceId, [], itemId);
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  const prompts = (conversation) =>
    conversation.lines
      .filter((line) => line.role === "person")
      .map((line) => line.text);
  try {
    await act(() => root.render(createElement(Harness)));
    await act(async () => {
      source.onopen?.();
      // The initial stream open schedules one resync on the next tick.
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await eventually(() => {
      assert.equal(home.state, "ready");
      assert.equal(item.state, "ready");
      assert.deepEqual(prompts(home), ["Prompt home", "Queued waiting_home"]);
      assert.deepEqual(prompts(item), ["Prompt item_a"]);
      assert.equal(item.inbox[0].id, "failed_a");
    });
    assert.ok(
      !calls.some(({ method }) => method === "POST"),
      "opening only reads",
    );
    assert.equal(home.breaks.length, 0);
    assert.equal(item.breaks.length, 0);
    const threadReads = calls.filter(({ path }) => path.endsWith("/thread"));
    assert.ok(threadReads.length >= 1);
    for (const { path, url } of threadReads)
      assert.deepEqual(
        [path, url.searchParams.get("eventsLimit")],
        [`/api/assistants/${assistantId}/items/${itemId}/thread`, "200"],
        "the item's conversation is read by the item, windowed",
      );
    assert.deepEqual(
      calls
        .filter(({ path }) => path.endsWith("/home-thread"))
        .map(({ path, url }) => [path, url.searchParams.get("eventsLimit")]),
      [[`/api/assistants/${assistantId}/home-thread`, "200"]],
      "the home is read once, windowed",
    );
    assert.ok(
      !calls.some(({ path }) => path === "/api/agent-sessions"),
      "no session list",
    );
    assert.ok(
      !calls.some(
        ({ path }) =>
          path === "/api/agent-sessions/item_a" ||
          path === "/api/agent-sessions/home",
      ),
      "no full transcript read",
    );
    assert.deepEqual(
      calls
        .filter(({ path }) => path.startsWith("/api/agent-sessions/"))
        .map(({ path }) => path)
        .filter(
          (path) => path.endsWith("/item_b") || path.endsWith("/channel"),
        ),
      [],
    );

    const listReads = () =>
      calls.filter(({ path }) => path.endsWith("/home-thread")).length;
    const classifiedReads = listReads();
    await act(async () => {
      emit("agent_session_started", stored.get("item_b"));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(
      listReads(),
      classifiedReads,
      "a known excluded session leaves both transcripts alone",
    );

    await act(() => item.retryInbox(item.inbox[0]));
    assert.equal(
      calls.find(({ path }) => path.endsWith("/failed_a/action")).body.action,
      "retry",
    );

    await act(() => item.send("Next item turn", "client-a"));
    assert.deepEqual(
      calls.find(
        ({ path, method }) => method === "POST" && path.endsWith("/inbox"),
      ).body,
      { text: "Next item turn", itemId, messageId: "client-a" },
    );
    await eventually(() => assert.ok(prompts(item).includes("Next item turn")));
    assert.ok(!prompts(home).includes("Next item turn"));

    // A session the home cannot place yet (its read fails) is not shown as
    // the home's: the home keeps what it showed and says the read failed;
    // the item's conversation, read by the item, is not touched by it.
    failMembership = true;
    const homeReads = listReads();
    const nextOther = session("item_b_2", 7, "running");
    stored.set(nextOther.id, nextOther);
    scoped.item_B.push(nextOther.id);
    await act(() => emit("agent_session_created", nextOther));
    await eventually(() => {
      assert.ok(listReads() > homeReads, "the announced session is placed");
      assert.equal(home.history.state.failed, true);
    });
    assert.equal(home.state, "ready");
    assert.ok(prompts(home).includes("Prompt home"));
    assert.ok(!prompts(home).includes("Prompt item_b_2"));
    assert.equal(item.state, "ready");
    assert.ok(prompts(item).includes("Prompt item_a"));
    assert.ok(!prompts(item).includes("Prompt item_b_2"));

    failMembership = false;
    const nextOwn = session("item_a_2", 8, "running");
    stored.set(nextOwn.id, nextOwn);
    scoped[itemId].push(nextOwn.id);
    await act(() => emit("resync"));
    await eventually(() => {
      assert.equal(item.latestSession?.id, nextOwn.id);
      assert.equal(item.breaks[0]?.nextSessionId, nextOwn.id);
      assert.equal(home.latestSession?.id, "home");
    });
    await act(() =>
      emit("agent_session_event", {
        id: "event_a_answer",
        sessionId: nextOwn.id,
        at: nextOwn.startedAt,
        label: "Assistant response",
        level: "info",
        detail: "Only this item sees this response",
        message: {
          id: "answer_a",
          kind: "assistant",
          text: "Only this item sees this response",
          at: nextOwn.startedAt,
        },
      }),
    );
    await eventually(() =>
      assert.ok(
        item.lines.some(
          ({ text }) => text === "Only this item sees this response",
        ),
      ),
    );
    assert.ok(
      !home.lines.some(
        ({ text }) => text === "Only this item sees this response",
      ),
    );
    await act(() => item.stopReply());
    await eventually(() =>
      assert.equal(item.latestSession?.status, "canceled"),
    );

    // The inbox's announcement finds the dispatch even if its lifecycle
    // event missed this tab.
    const fromQueue = session("item_a_3", 9, "running");
    Object.assign(fromQueue.input, {
      id: "client-a",
      prompt: "Next item turn",
    });
    stored.set(fromQueue.id, fromQueue);
    scoped[itemId].push(fromQueue.id);
    const pending = inbox[itemId].find((entry) => entry.id === "client-a");
    Object.assign(pending, { sessionId: fromQueue.id, status: "delivered" });
    await act(() =>
      emit("account_data_changed", { resources: ["assistantInbox"] }),
    );
    await eventually(() => {
      assert.equal(item.latestSession?.id, fromQueue.id);
      assert.equal(home.latestSession?.id, "home");
      assert.equal(
        prompts(item).filter((text) => text === "Next item turn").length,
        1,
      );
    });
  } finally {
    await act(() => root.unmount());
  }
});

test("going back to an item shows its held conversation and reads no transcript again", async () => {
  const windowed = (id, offset, text) => {
    const entry = session(id, offset);
    entry.events = [
      {
        id: `${id}_answer`,
        sessionId: id,
        at: entry.startedAt,
        label: "Assistant response",
        level: "info",
        detail: text,
        message: {
          id: `${id}_msg`,
          kind: "assistant",
          text,
          at: entry.startedAt,
        },
      },
    ];
    entry.eventsAfter = `${id}_cursor`;
    return entry;
  };
  const threads = {
    item_A: { sessions: [windowed("a1", 1, "Answer A")], earlier: [] },
    item_B: { sessions: [windowed("b1", 2, "Answer B")], earlier: [] },
  };
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "https://foundry.example");
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    const json = (value) =>
      new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json" },
      });
    const thread = /\/items\/([^/]+)\/thread$/.exec(url.pathname);
    if (thread) return json(threads[thread[1]]);
    const after = url.searchParams.get("eventsAfter");
    if (after)
      return json({
        ...session(url.pathname.split("/").at(-1), 0),
        events: [],
        eventsAfter: after,
      });
    if (url.pathname.endsWith("/inbox")) return json([]);
    if (url.pathname.endsWith("/conversation-breaks")) return json([]);
    throw new Error(`Unexpected ${method} ${url}`);
  };
  let item;
  function Shown({ itemId: shown }) {
    item = useAssistantConversation(assistantId, workspaceId, [], shown);
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  const show = (id) =>
    act(() => root.render(createElement(Shown, { key: id, itemId: id })));
  const answers = () =>
    item.lines.filter((line) => line.role === "assistant").map((l) => l.text);
  const threadReads = (id) =>
    calls.filter((call) => call.includes(`/items/${id}/thread`)).length;
  try {
    await show("item_A");
    await act(async () => {
      source.onopen?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await eventually(() => assert.deepEqual(answers(), ["Answer A"]));
    await show("item_B");
    await eventually(() => assert.deepEqual(answers(), ["Answer B"]));
    // A live event of A while B shows keeps A's held conversation current.
    await act(() =>
      emit("agent_session_event", {
        id: "a1_more",
        sessionId: "a1",
        at: new Date(base + 50).toISOString(),
        label: "Assistant response",
        level: "info",
        detail: "Later A",
        message: {
          id: "a1_more_msg",
          kind: "assistant",
          text: "Later A",
          at: new Date(base + 50).toISOString(),
        },
      }),
    );
    const before = calls.length;
    await show("item_A");
    // Shown at once, from what the tab holds.
    assert.equal(item.state, "ready");
    assert.deepEqual(answers(), ["Answer A", "Later A"]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    assert.ok(threadReads("item_A") >= 1);
    assert.ok(
      !calls
        .slice(before)
        .some(
          (call) =>
            call.includes("/thread") || call.includes("/agent-sessions/"),
        ),
      "no transcript request when going back",
    );
  } finally {
    await act(() => root.unmount());
  }
});

test("an item's older messages come by page, then by earlier session", async () => {
  const older = session("old", 1);
  const latest = session("new", 2);
  latest.eventsBefore = "new_before";
  latest.eventsAfter = "new_after";
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "https://foundry.example");
    calls.push(`${url.pathname}${url.search}`);
    const json = (value) =>
      new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json" },
      });
    if (url.pathname.endsWith("/thread"))
      return json({
        sessions: [latest],
        earlier: [{ id: older.id, createdAt: older.startedAt }],
      });
    if (url.pathname === "/api/agent-sessions/new")
      return json({
        ...latest,
        eventsBefore: undefined,
        eventsAfter: undefined,
      });
    if (url.pathname === "/api/agent-sessions/old")
      return json({ ...older, eventsAfter: "old_after" });
    if (url.pathname.endsWith("/inbox")) return json([]);
    if (url.pathname.endsWith("/conversation-breaks")) return json([]);
    throw new Error(`Unexpected ${url}`);
  };
  let item;
  function Shown() {
    item = useAssistantConversation(assistantId, workspaceId, [], "item_P");
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  try {
    await act(() => root.render(createElement(Shown)));
    await act(async () => {
      source.onopen?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await eventually(() => {
      assert.equal(item.state, "ready");
      assert.equal(item.history.moreEarlier, true);
      assert.deepEqual(Object.keys(item.history.state.earlier), ["new"]);
      assert.deepEqual(item.shownSessionIds, ["new"]);
    });
    // The newest session's older page first: no gap inside it.
    await act(() => item.history.loadEarlier());
    await eventually(() =>
      assert.deepEqual(Object.keys(item.history.state.earlier), []),
    );
    assert.ok(
      calls.includes(
        "/api/agent-sessions/new?eventsBefore=new_before&eventsLimit=200",
      ),
    );
    // Then the session before it, with its latest window.
    await act(() => item.history.loadEarlier());
    await eventually(() => {
      assert.deepEqual(item.shownSessionIds, ["old", "new"]);
      assert.equal(item.history.moreEarlier, false);
    });
    assert.ok(calls.includes("/api/agent-sessions/old?eventsLimit=200"));
  } finally {
    await act(() => root.unmount());
  }
});

test("going back to the home shows its held conversation and reads nothing", async () => {
  const windowed = (id, offset, text) => {
    const entry = session(id, offset);
    entry.events = [
      {
        id: `${id}_answer`,
        sessionId: id,
        at: entry.startedAt,
        label: "Assistant response",
        level: "info",
        detail: text,
        message: {
          id: `${id}_msg`,
          kind: "assistant",
          text,
          at: entry.startedAt,
        },
      },
    ];
    entry.eventsAfter = `${id}_answer`;
    return entry;
  };
  const helper = {
    ...session("helper", 3, "running"),
    parentSessionId: "h2",
    title: "Budget page",
  };
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "https://foundry.example");
    calls.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
    const json = (value) =>
      new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json" },
      });
    if (url.pathname.endsWith("/home-thread"))
      return json({
        sessions: [windowed("h2", 2, "Home answer")],
        earlier: [{ id: "h1", createdAt: new Date(base).toISOString() }],
        children: [helper],
      });
    const thread = /\/items\/([^/]+)\/thread$/.exec(url.pathname);
    if (thread)
      return json({
        sessions: [windowed("i1", 4, "Item answer")],
        earlier: [],
      });
    if (url.pathname.endsWith("/inbox")) return json([]);
    if (url.pathname.endsWith("/conversation-breaks")) return json([]);
    throw new Error(`Unexpected ${url}`);
  };
  let shown;
  function Shown({ itemId: scope }) {
    shown = useAssistantConversation(assistantId, workspaceId, [], scope);
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  const show = (scope) =>
    act(() =>
      root.render(
        createElement(Shown, { key: scope ?? "home", itemId: scope }),
      ),
    );
  const answers = () =>
    shown.lines.filter((line) => line.role === "assistant").map((l) => l.text);
  const transcriptReads = (from = 0) =>
    calls
      .slice(from)
      .filter(
        (call) =>
          call.includes("thread") ||
          call.includes("/agent-sessions") ||
          call.includes("item-conversation-sessions"),
      );
  try {
    await show(undefined);
    await act(async () => {
      source.onopen?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await eventually(() => assert.deepEqual(answers(), ["Home answer"]));
    // One windowed read: no session list, no full transcript.
    assert.deepEqual(transcriptReads(), [
      `GET /api/assistants/${assistantId}/home-thread?eventsLimit=200`,
    ]);
    assert.equal(shown.history.moreEarlier, true);
    assert.ok(shown.sessionIds.has("h1"), "an earlier part is the home's");
    // The helper its turn started names a handoff, and follows the stream.
    assert.equal(
      shown.knownSessions.find((entry) => entry.id === "helper")?.title,
      "Budget page",
    );
    await act(() =>
      emit("agent_session_completed", { ...helper, status: "completed" }),
    );
    await eventually(() =>
      assert.equal(
        shown.knownSessions.find((entry) => entry.id === "helper")?.status,
        "completed",
      ),
    );

    await show("item_A");
    await eventually(() => assert.deepEqual(answers(), ["Item answer"]));
    const before = calls.length;
    const started = performance.now();
    await show(undefined);
    // Shown at once, from what the tab holds.
    assert.equal(shown.state, "ready");
    assert.deepEqual(answers(), ["Home answer"]);
    const elapsed = performance.now() - started;
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    assert.deepEqual(transcriptReads(before), [], "no request going back");
    assert.ok(elapsed < 1000, `going back took ${elapsed} ms`);
  } finally {
    await act(() => root.unmount());
  }
});
