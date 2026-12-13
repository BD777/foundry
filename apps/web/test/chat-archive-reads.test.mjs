import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { installScopedDom, mockJsonFetch } from "./harness/dom.mjs";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const session = (id) => ({
  id,
  workspaceId: "ws_reads",
  source: "chat",
  threadId: id,
  status: "completed",
  title: id,
  archivedAt: "2026-12-01T00:00:00Z",
});

async function mountArchive(t, scope, handler) {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch(handler);
  t.after(() => fetch.restore());
  const { useChatArchive } =
    await import("../src/features/chat/archive/use-chat-archive.ts");
  // Nothing this test leaves held keeps the process alive.
  const { liveStore } = await import("../src/live/index.ts");
  t.after(() => liveStore.clear());
  let archive;
  function Harness({ scope }) {
    archive = useChatArchive("ws_reads", scope);
    return null;
  }
  const mounted = await dom.mount(createElement(Harness, { scope }));
  return {
    dom,
    fetch,
    get archive() {
      return archive;
    },
    async show(next) {
      await mounted.rerender(createElement(Harness, { scope: next }));
      await dom.act(async () => settle());
    },
    async idle() {
      await dom.act(async () => settle());
    },
    act: dom.act,
  };
}

const archiveHandler = (_method, url) => {
  if (url.pathname === "/api/agent-sessions/archive-count") return { count: 3 };
  if (url.pathname === "/api/agent-sessions")
    return [session("sess_a"), session("sess_b")];
  if (url.pathname === "/api/chats") return [session("chat_c")];
  return undefined;
};

// CHAT-31: the archived rows (hundreds, with prompts) are read only while
// the archive view is shown; the page reads the count.
test("archive rows are read only while the archive view is shown", async (t) => {
  const page = await mountArchive(
    t,
    { active: true, rows: false },
    archiveHandler,
  );
  await page.idle();
  assert.deepEqual(
    page.fetch.calls.map((call) => call.path),
    ["/api/agent-sessions/archive-count"],
  );
  assert.equal(page.archive.count, 3);
  assert.equal(page.archive.rows.sessions.length, 0);

  await page.show({ active: true, rows: true });
  const lists = page.fetch.calls.filter(
    (call) => call.path !== "/api/agent-sessions/archive-count",
  );
  assert.deepEqual(lists.map((call) => call.path).sort(), [
    "/api/agent-sessions",
    "/api/chats",
  ]);
  const sessions = lists.find((call) => call.path === "/api/agent-sessions");
  assert.equal(sessions.query.get("archived"), "only");
  assert.equal(sessions.query.get("view"), "list");
  assert.equal(page.archive.rows.sessions.length, 2);
  assert.equal(
    page.archive.count,
    3,
    "the rows give the count: 2 sessions + 1 chat",
  );

  const before = page.fetch.calls.length;
  await page.show({ active: true, rows: false });
  assert.equal(
    page.fetch.calls.length,
    before,
    "closing the view reads nothing",
  );
  assert.equal(
    page.archive.rows.sessions.length,
    2,
    "the rows read stay held after the view closes",
  );

  // An event after that keeps the held rows current, rows being all it reads.
  await page.act(async () => {
    void page.archive.refresh();
    await settle();
  });
  assert.deepEqual(
    page.fetch.calls
      .slice(before)
      .map((call) => call.path)
      .sort(),
    ["/api/agent-sessions", "/api/chats"],
  );
});

// A chat opened from the archive view is found in the rows already read:
// no lookup by id, so no "Opening…" in between.
test("a chat opened from the archive view resolves from the held rows", async (t) => {
  const page = await mountArchive(
    t,
    { active: true, rows: true },
    archiveHandler,
  );
  await page.idle();
  const { useChatSelection } =
    await import("../src/features/chat/session/use-chat-selection.ts");
  const dom = page.dom;
  let selection;
  function Opened({ sessions }) {
    selection = useChatSelection({
      nativeChats: [],
      ready: true,
      selectedChatId: "sess_a",
      sessions,
      workspaceId: "ws_reads",
    });
    return null;
  }
  await page.show({ active: true, rows: false });
  const before = page.fetch.calls.length;
  await dom.mount(createElement(Opened, { sessions: page.archive.sessions }));
  await page.idle();
  assert.equal(selection.linked.state, "none");
  assert.equal(selection.selectedThread?.id, "sess_a");
  assert.equal(
    page.fetch.calls.length,
    before,
    "the chat is not looked up by id",
  );
});

test("an inactive archive reads nothing", async (t) => {
  const page = await mountArchive(
    t,
    { active: false, rows: false },
    archiveHandler,
  );
  await page.idle();
  assert.equal(page.fetch.calls.length, 0);
});

test("a read asked for while one runs waits for one follow-up, however many ask", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let held = true;
  const page = await mountArchive(
    t,
    { active: true, rows: false },
    async (method, url) => {
      if (url.pathname === "/api/agent-sessions/archive-count" && held) {
        held = false;
        await gate;
      }
      return archiveHandler(method, url);
    },
  );
  await page.idle();
  assert.equal(page.fetch.calls.length, 1, "the first read is in flight");
  await page.act(async () => {
    void page.archive.refresh();
    void page.archive.refresh();
    void page.archive.refresh();
    await settle();
  });
  assert.equal(page.fetch.calls.length, 1, "no read starts beside it");
  release();
  await page.idle();
  assert.equal(page.fetch.calls.length, 2, "one follow-up serves all three");
});

// Archived here while the archive view was never opened: the chat is hidden
// until the chat list leaves it out; restored elsewhere, it shows again.
test("a chat archived here shows again when it comes back to the chat list", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch((method, url) => {
    if (method === "POST" && url.pathname === "/api/chats/archive")
      return { archived: ["sess_x"], batchId: "batch_1" };
    if (url.pathname === "/api/agent-sessions/archive-count")
      return { count: 1 };
    return undefined;
  });
  t.after(() => fetch.restore());
  const { useChatArchive } =
    await import("../src/features/chat/archive/use-chat-archive.ts");
  const { liveStore } = await import("../src/live/index.ts");
  t.after(() => liveStore.clear());
  const active = { ...session("sess_x"), archivedAt: undefined };
  let archive;
  function Harness({ sessions }) {
    archive = useChatArchive("ws_reads", {
      active: true,
      rows: false,
      listed: { chats: [], sessions },
    });
    return null;
  }
  const mounted = await dom.mount(
    createElement(Harness, { sessions: [active] }),
  );
  await dom.act(async () => settle());
  await dom.act(async () => {
    await archive.change({ chatIds: ["sess_x"] });
  });
  assert.equal(archive.hidden.has("sess_x"), true, "hidden at once");
  // The list read again leaves it out.
  await mounted.rerender(createElement(Harness, { sessions: [] }));
  await dom.act(async () => settle());
  // Restored in another tab: the list shows it again, and so does this tab.
  await mounted.rerender(createElement(Harness, { sessions: [active] }));
  await dom.act(async () => settle());
  assert.equal(archive.hidden.has("sess_x"), false);
  assert.equal(
    fetch.calls.some((call) => call.path === "/api/chats"),
    false,
    "the rows were never read",
  );
});
