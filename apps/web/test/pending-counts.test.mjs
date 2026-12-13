import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { createRoot } = await setupDom({ url: "https://foundry.example/" });
Object.defineProperty(globalThis, "BroadcastChannel", {
  configurable: true,
  value: undefined,
});
let stream;
let streamed = 0;
// Never opened: a first open counts as a resync and reads every entry
// again, which these tests do not exercise. Messages arrive regardless.
globalThis.EventSource = class {
  readyState = 1;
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
const {
  usePendingItems,
  prefetchOpenPendingItems,
  prefetchPendingInbox,
  useHeldOpenPendingItems,
} = await import("../src/features/pending/use-pending-items.ts");
const { usePendingCounts, countsOf, changedCounts } =
  await import("../src/features/pending/pending-counts.ts");
const { liveStore } = await import("../src/live/index.ts");
// Each test reads its own server; nothing held keeps the process alive.
afterEach(() => liveStore.clear());

const item = (fields) => ({
  id: "pnd_1",
  workspaceId: "ws_1",
  sessionId: "sess_1",
  source: "question",
  state: "open",
  title: "Keep the closed rows blocked?",
  excerpt: "Keep the closed rows blocked?",
  occurrences: 1,
  createdAt: "2026-10-29T08:00:00Z",
  updatedAt: "2026-10-29T08:00:00Z",
  ...fields,
});

/** Counts without any Issue item: both tallies are the same. */
const tallied = (fields) => {
  const tally = {
    open: 0,
    assistantOpen: 0,
    noticeOpen: 0,
    bySession: {},
    ...fields,
  };
  return { ...tally, withoutIssues: tally };
};

const answer = (data) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** Answers the list and the counts reads; `paths` records what was asked. */
function serverWith({ counts, list }) {
  const paths = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    paths.push(path);
    if (init.method === "POST")
      return answer({ ...list.items[0], state: "done" });
    if (path === "/api/pending-items/counts") return answer(counts);
    if (path.startsWith("/api/pending-items"))
      return answer({ assistants: [], ...list });
    return answer({});
  };
  return paths;
}

async function mount(Probe) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return async () => {
    await act(async () => root.unmount());
    host.remove();
  };
}

test("the shell reads only the counts, without the Issues' share while Issues are off", async () => {
  const paths = serverWith({
    counts: {
      open: 3,
      assistantOpen: 2,
      noticeOpen: 2,
      bySession: { sess_1: 3 },
      withoutIssues: {
        open: 2,
        assistantOpen: 1,
        noticeOpen: 1,
        bySession: { sess_1: 2 },
      },
    },
    list: { items: [] },
  });
  let seen;
  const unmount = await mount(function Probe() {
    seen = usePendingCounts();
    return null;
  });
  try {
    assert.deepEqual(paths, ["/api/pending-items/counts"]);
    assert.deepEqual(seen, {
      open: 2,
      assistantOpen: 1,
      noticeOpen: 1,
      bySession: { sess_1: 2 },
    });
  } finally {
    await unmount();
  }
});

test("a page reads the part of the list it shows", async () => {
  const paths = serverWith({ counts: {}, list: { items: [item({})] } });
  const unmount = await mount(function Probe() {
    usePendingItems();
    usePendingItems("open");
    usePendingItems({ sessionId: "sess_1" });
    return null;
  });
  try {
    assert.ok(paths.includes("/api/pending-items"));
    assert.ok(paths.includes("/api/pending-items?state=open"));
    assert.ok(paths.includes("/api/pending-items?state=open&sessionId=sess_1"));
  } finally {
    await unmount();
  }
});

test("a change of the person's items reads the counts and the lists shown, nothing else", async () => {
  const paths = serverWith({
    counts: tallied({ open: 1, bySession: { sess_1: 1 } }),
    list: { items: [item({})] },
  });
  const unmount = await mount(function Probe() {
    usePendingCounts();
    usePendingItems({ sessionId: "sess_1" });
    return null;
  });
  const settle = () =>
    act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
  try {
    assert.equal(paths.length, 2);
    await act(async () =>
      emit("account_data_changed", { resources: ["chatReadState"] }),
    );
    await settle();
    assert.equal(paths.length, 2, "another resource reads nothing");

    // The chat's own cards read at once, not after the counts grew.
    await act(async () =>
      emit("account_data_changed", { resources: ["pendingItems"] }),
    );
    await settle();
    assert.deepEqual(paths.slice(2).sort(), [
      "/api/pending-items/counts",
      "/api/pending-items?state=open&sessionId=sess_1",
    ]);

    // Nothing announced: no reads (the clock's safety read is a minute).
    await settle();
    assert.equal(paths.length, 4);
  } finally {
    await unmount();
  }
});

test("a growing native chat reads no pending data; a chat leaving the list or a changed archive does", async () => {
  const paths = serverWith({
    counts: tallied({ open: 1, bySession: { sess_1: 1 } }),
    list: { items: [item({})] },
  });
  const unmount = await mount(function Probe() {
    usePendingCounts();
    return null;
  });
  const settle = () =>
    act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
  try {
    assert.equal(paths.length, 1);
    await act(async () =>
      emit("chats_changed", {
        workspaceId: "ws_1",
        chats: [{ id: "chat_1" }],
        removed: [],
      }),
    );
    await settle();
    assert.equal(paths.length, 1, "a chat that grows changes no count");
    await act(async () =>
      emit("chats_changed", {
        workspaceId: "ws_1",
        chats: [],
        removed: ["chat_1"],
      }),
    );
    await settle();
    assert.equal(paths.length, 2, "an archived native chat leaves the list");
    await act(async () =>
      emit("foundry_data_changed", {
        workspaceId: "ws_1",
        resources: ["chats", "agentSessions"],
      }),
    );
    await settle();
    assert.equal(paths.length, 3, "a native archive changed");
    await act(async () =>
      emit("foundry_data_changed", {
        workspaceId: "ws_1",
        resources: ["chats"],
      }),
    );
    await settle();
    assert.equal(paths.length, 3);
  } finally {
    await unmount();
  }
});

test("open items are held only while a chat has a request; a chat bar and the assistant's pages open with them", async () => {
  const paths = serverWith({ counts: {}, list: { items: [item({})] } });
  let enabled = false;
  const seen = [];
  const unmount = await mount(function Probe() {
    useHeldOpenPendingItems(enabled);
    return null;
  });
  try {
    assert.deepEqual(paths, [], "no chat has a request: nothing is read");
    await unmount();
    enabled = true;
    const again = await mount(function Probe() {
      useHeldOpenPendingItems(enabled);
      return null;
    });
    assert.deepEqual(paths, ["/api/pending-items?state=open"]);
    // A chat's bar shows the list held, without a read of its own.
    const bar = await mount(function Probe() {
      seen.push(usePendingItems("open").list);
      return null;
    });
    assert.equal(seen[0]?.items[0].id, "pnd_1");
    assert.equal(paths.length, 1);
    await bar();
    await again();
  } finally {
    liveStore.clear();
  }
  // The assistant's pages: read ahead as the person heads there.
  prefetchOpenPendingItems();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(paths.slice(1), ["/api/pending-items?state=open"]);
});

test("the Pending page's list read ahead opens with the page", async () => {
  const paths = serverWith({
    counts: {},
    list: { items: [item({ id: "ahead" })] },
  });
  prefetchPendingInbox();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(paths, ["/api/pending-items"]);
  const seen = [];
  const unmount = await mount(function Probe() {
    seen.push(usePendingItems().list);
    return null;
  });
  try {
    assert.equal(seen[0]?.items[0].id, "ahead", "no loading in between");
    assert.deepEqual(paths, ["/api/pending-items"], "no second read");
  } finally {
    await unmount();
  }
  // Left, the list stays for the person's return.
  const back = [];
  const again = await mount(function Probe() {
    back.push(usePendingItems().list);
    return null;
  });
  try {
    assert.equal(back[0]?.items[0].id, "ahead");
    assert.equal(paths.length, 1);
  } finally {
    await again();
  }
});

test("an answer lowers the counts at once, before the read that confirms it", async () => {
  serverWith({
    counts: tallied({ open: 2, bySession: { sess_1: 2 } }),
    list: { items: [item({ id: "a" }), item({ id: "b" })] },
  });
  let seen;
  const unmount = await mount(function Probe() {
    seen = {
      counts: usePendingCounts(),
      pending: usePendingItems({ sessionId: "sess_1" }),
    };
    return null;
  });
  try {
    assert.equal(seen.counts.open, 2);
    let outcome;
    const hold = new Promise((resolve) => (outcome = resolve));
    const read = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) =>
      init.method === "POST"
        ? answer({ ...item({ id: "a" }), state: "done" })
        : hold.then(() => read(url, init));
    await act(async () => {
      await seen.pending.changeState(seen.pending.list.items[0], "done");
    });
    assert.equal(seen.counts.open, 1);
    assert.deepEqual(seen.counts.bySession, { sess_1: 1 });
    outcome();
  } finally {
    await unmount();
  }
});

test("an answer whose announcement was read before the answer returned is not counted twice", async () => {
  serverWith({
    counts: tallied({ open: 2, bySession: { sess_1: 2 } }),
    list: { items: [item({ id: "a" }), item({ id: "b" })] },
  });
  let seen;
  const unmount = await mount(function Probe() {
    seen = {
      counts: usePendingCounts(),
      pending: usePendingItems({ sessionId: "sess_1" }),
    };
    return null;
  });
  try {
    assert.equal(seen.counts.open, 2);
    // The server records the answer and announces it; the counts read that
    // follows answers before the answer itself does (a slow link).
    let answered;
    const answering = new Promise((resolve) => (answered = resolve));
    globalThis.fetch = async (url, init = {}) => {
      const path = String(url).replace(/^https?:\/\/[^/]+/, "");
      if (init.method === "POST")
        return answering.then(() =>
          answer({ ...item({ id: "a" }), state: "done" }),
        );
      if (path === "/api/pending-items/counts")
        return answer(tallied({ open: 1, bySession: { sess_1: 1 } }));
      return answer({ assistants: [], items: [item({ id: "b" })] });
    };
    let done;
    await act(async () => {
      done = seen.pending.changeState(seen.pending.list.items[0], "done");
    });
    await act(async () =>
      emit("account_data_changed", { resources: ["pendingItems"] }),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.equal(seen.counts.open, 1, "the read already counts the answer");
    await act(async () => {
      answered();
      await done;
    });
    assert.equal(seen.counts.open, 1);
    assert.deepEqual(seen.counts.bySession, { sess_1: 1 });
  } finally {
    await unmount();
  }
});

test("while Issues are off every count leaves out the Issues' items; on, it holds them", () => {
  const body = {
    open: 2,
    assistantOpen: 2,
    noticeOpen: 2,
    bySession: { sess_1: 2 },
    withoutIssues: {
      open: 1,
      assistantOpen: 1,
      noticeOpen: 1,
      bySession: { sess_1: 1 },
    },
  };
  assert.deepEqual(countsOf(body, false), body.withoutIssues);
  assert.deepEqual(countsOf(body, true), {
    open: 2,
    assistantOpen: 2,
    noticeOpen: 2,
    bySession: { sess_1: 2 },
  });
  assert.deepEqual(countsOf(body), body.withoutIssues, "Issues are off");
});

test("answering an Issue's item changes only the counts with Issues", () => {
  const body = {
    open: 2,
    assistantOpen: 0,
    noticeOpen: 0,
    bySession: { sess_1: 2 },
    withoutIssues: {
      open: 1,
      assistantOpen: 0,
      noticeOpen: 0,
      bySession: { sess_1: 1 },
    },
  };
  const issueItem = item({ id: "i", issueId: "iss_1" });
  const changed = changedCounts(body, issueItem, {
    ...issueItem,
    state: "done",
  });
  assert.equal(changed.open, 1);
  assert.deepEqual(changed.withoutIssues, body.withoutIssues);
  const plain = item({ id: "p" });
  const answered = changedCounts(body, plain, { ...plain, state: "done" });
  assert.deepEqual(answered.withoutIssues, {
    open: 0,
    assistantOpen: 0,
    noticeOpen: 0,
    bySession: {},
  });
});
