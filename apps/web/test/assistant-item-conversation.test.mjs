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

// What a test leaves held in the live store is dropped: the next test reads
// anew, and no held entry keeps the process alive.
afterEach(async () => (await import("../src/live/index.ts")).liveStore.clear());

test("home and item scope stay isolated on initial fetch, live events, rollover, resync and inbox actions", async () => {
  const stored = new Map(
    [
      session("home", 1),
      session("item_a", 2, "failed"),
      session("item_b", 3),
      session("channel", 4),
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
    calls.push({ method, path: url.pathname, scope, body });
    if (url.pathname === "/api/agent-sessions")
      return json([...stored.values()]);
    if (url.pathname.endsWith("/item-conversation-sessions"))
      return failMembership
        ? json({ error: "Unavailable" }, 503)
        : json(scope ? (scoped[scope] ?? []) : Object.values(scoped).flat());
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
      calls.filter(({ path }) => path === "/api/agent-sessions").length;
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

    // A novel id in the assistant's workspace gives neither view permission
    // to display it while the server's membership snapshot is unavailable.
    failMembership = true;
    const nextOther = session("item_b_2", 7, "running");
    stored.set(nextOther.id, nextOther);
    scoped.item_B.push(nextOther.id);
    await act(() => emit("agent_session_created", nextOther));
    await eventually(() => {
      assert.equal(home.state, "failed");
      assert.equal(item.state, "failed");
      assert.ok(!prompts(home).some((text) => text.startsWith("Prompt ")));
      assert.ok(!prompts(item).some((text) => text.startsWith("Prompt ")));
    });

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
