import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { createRoot } = await setupDom({ url: "https://foundry.example/" });
const { usePendingItems } =
  await import("../src/features/pending/use-pending-items.ts");
const { usePendingCounts } =
  await import("../src/features/pending/pending-counts.ts");
const { refreshPending } =
  await import("../src/features/pending/pending-reader.ts");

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
      issueOpen: 1,
      assistantOpen: 1,
      noticeOpen: 2,
      bySession: { sess_1: 2 },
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
      noticeOpen: 2,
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

test("a list that holds the whole inbox feeds the counts, which then read nothing", async () => {
  const paths = serverWith({
    counts: {
      open: 9,
      issueOpen: 0,
      assistantOpen: 0,
      noticeOpen: 0,
      bySession: {},
    },
    list: {
      items: [
        item({ id: "a" }),
        item({ id: "b", sessionId: "sess_2" }),
        item({ id: "c", state: "done" }),
      ],
    },
  });
  let seen;
  const unmount = await mount(function Probe() {
    // As in the app, the page below the shell mounts first.
    const pending = usePendingItems();
    seen = { counts: usePendingCounts(), pending };
    return null;
  });
  try {
    assert.ok(!paths.includes("/api/pending-items/counts"), paths.join());
    assert.deepEqual(seen.counts, {
      open: 2,
      assistantOpen: 0,
      noticeOpen: 0,
      bySession: { sess_1: 1, sess_2: 1 },
    });
    refreshPending();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.ok(!paths.includes("/api/pending-items/counts"), paths.join());
  } finally {
    await unmount();
  }
});

test("an answer lowers the counts at once, before the read that confirms it", async () => {
  serverWith({
    counts: {
      open: 2,
      issueOpen: 0,
      assistantOpen: 0,
      noticeOpen: 0,
      bySession: { sess_1: 2 },
    },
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
