// DEV-419: an item's unread reply, its place on the Needs you page, the
// seen mark while the conversation is on screen, and the question card's
// link to the reply of the turn that asked.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/items",
});
const { i18n } = await import("../src/i18n/index.ts");
const { liveStore } = await import("../src/live/index.ts");
await i18n.changeLanguage("en");
const { hasUnreadReply } = await import("../src/lib/item-replies.ts");
const { ItemsList } =
  await import("../src/features/personal-agent/items-list.tsx");
const { ItemsCard } =
  await import("../src/features/personal-agent/items-card.tsx");
const { useItemAnswerSeen } =
  await import("../src/features/personal-agent/use-item-answer-seen.ts");
const { UnreadItemRepliesView, useUnreadItemReplies } =
  await import("../src/features/pending/unread-item-replies.tsx");
const { TurnReplyLink } =
  await import("../src/components/conversation/turn-reply-link.tsx");

globalThis.EventSource = class {
  addEventListener() {}
  close() {}
};
const calls = [];
let answer = () => undefined;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "https://foundry.example");
  const method = (init.method ?? "GET").toUpperCase();
  calls.push({ method, path: url.pathname, query: url.searchParams });
  const value = answer(method, url);
  if (value instanceof Response) return value;
  return value === undefined
    ? new Response(JSON.stringify({ error: "not found" }), { status: 404 })
    : new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
};

const now = new Date().toISOString();
function item(id, fields = {}) {
  return {
    id,
    intentRevision: 1,
    revision: 1,
    owner: "assistant",
    text: `item ${id}`,
    remind: false,
    status: "open",
    createdAt: now,
    updatedAt: now,
    helpers: [],
    ...fields,
  };
}
const question = { id: "pnd_q", source: "assistant_question", state: "open" };
// The Server decides when a request stands for the answer (activity).
const request = { tier: "you", reason: "request" };
const running = { tier: "running", reason: "holder_running" };

async function mount(component, props) {
  liveStore.clear();
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(component, props)));
  return {
    container,
    rerender: (next) =>
      act(async () => root.render(createElement(component, next))),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
function setVisible(visible) {
  Object.defineProperty(window.document, "visibilityState", {
    configurable: true,
    value: visible ? "visible" : "hidden",
  });
  window.document.dispatchEvent(new window.Event("visibilitychange"));
}

test("a reply counts as unread, running or not, while no request stands for it", () => {
  assert.equal(hasUnreadReply(item("a", { answerUnread: true })), true);
  assert.equal(hasUnreadReply(item("b", { answerUnread: false })), false);
  assert.equal(
    hasUnreadReply(
      item("c", {
        answerUnread: true,
        needsYou: [question],
        activity: request,
      }),
    ),
    false,
  );
  assert.equal(
    hasUnreadReply(item("d", { answerUnread: true, activity: running })),
    true,
    "work running on the item does not hide its unread reply",
  );
  assert.equal(
    hasUnreadReply(item("e", { answerUnread: true, archivedAt: now })),
    false,
  );
});

test("item rows mark a new reply, and the card's own request instead of it", async () => {
  const items = [
    item("1", { text: "unread plan", answerUnread: true, answerAt: now }),
    item("2", {
      text: "asked plan",
      answerUnread: true,
      needsYou: [question],
      activity: request,
    }),
    item("3", { text: "seen plan", answerUnread: false }),
  ];
  const list = await mount(ItemsList, {
    items,
    workspaces: [],
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  const row = (title) =>
    list.container.querySelector(`button[title="${title}"]`);
  assert.ok(row("unread plan").querySelector('[data-unread-reply="true"]'));
  assert.match(row("unread plan").textContent, /New reply/);
  assert.equal(
    row("asked plan").querySelector('[data-unread-reply="true"]'),
    null,
  );
  assert.equal(
    row("seen plan").querySelector('[data-unread-reply="true"]'),
    null,
  );
  await list.unmount();

  const card = await mount(ItemsCard, {
    open: { items, total: 3, offset: 0 },
    openError: "",
    closed: [],
    tasks: [],
    projectName: () => undefined,
    onTick: async () => {},
    onOpenAll: () => {},
    onOpenItem: () => {},
  });
  assert.equal(
    card.container.querySelectorAll('[data-unread-reply="true"]').length,
    1,
  );
  await card.unmount();
});

test("the Needs you page lists unread replies no request covers, newest first", async () => {
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? {
          items: [
            item("old", {
              text: "older reply",
              answerUnread: true,
              answerAt: "2026-12-15T01:00:00Z",
            }),
            item("new", {
              text: "newer reply",
              answerUnread: true,
              answerAt: "2026-12-15T02:00:00Z",
            }),
            item("asked", {
              text: "asked reply",
              answerUnread: true,
              needsYou: [question],
              activity: request,
            }),
            item("read", { text: "read reply", answerUnread: false }),
          ],
          total: 4,
          offset: 0,
        }
      : undefined;
  function Page() {
    return createElement(UnreadItemRepliesView, {
      items: useUnreadItemReplies(),
    });
  }
  const page = await mount(Page, {});
  await settle();
  const section = page.container.querySelector(
    'section[aria-label="Unread replies"]',
  );
  assert.ok(section, "the section shows");
  const rows = [...section.querySelectorAll("li")].map((li) =>
    li.textContent.trim(),
  );
  assert.equal(rows.length, 2);
  assert.match(rows[0], /newer reply/);
  assert.match(rows[1], /older reply/);
  assert.doesNotMatch(section.textContent, /asked reply|read reply/);
  const read = calls.find((call) => call.path === "/api/personal-agent/items");
  assert.equal(read.query.get("view"), "open");
  await page.unmount();
  answer = () => undefined;
});

test("looking at the conversation marks an unread reply once per answer, only when visible", async () => {
  calls.length = 0;
  answer = (method, url) =>
    method === "POST" && url.pathname.endsWith("/seen")
      ? { answerUnread: false, answerAt: "2026-12-15T02:00:00Z" }
      : undefined;
  function Viewer({ value, viewing }) {
    useItemAnswerSeen(value, viewing);
    return null;
  }
  const seen = () =>
    calls.filter(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/personal-agent/items/pai_1/seen",
    ).length;
  setVisible(false);
  const unread = {
    id: "pai_1",
    answerUnread: true,
    answerAt: "2026-12-15T02:00:00Z",
  };
  const view = await mount(Viewer, { value: unread, viewing: true });
  await settle();
  assert.equal(seen(), 0, "a hidden tab marks nothing");
  await act(async () => setVisible(true));
  await settle();
  assert.equal(seen(), 1);
  await view.rerender({ value: { ...unread }, viewing: true });
  await settle();
  assert.equal(seen(), 1, "the same answer is not marked twice");
  await view.rerender({
    value: { ...unread, answerAt: "2026-12-15T03:00:00Z" },
    viewing: true,
  });
  await settle();
  assert.equal(seen(), 2, "a new answer while on screen is marked");
  await view.rerender({
    value: { ...unread, answerUnread: false, answerAt: "2026-12-15T04:00:00Z" },
    viewing: true,
  });
  await settle();
  assert.equal(seen(), 2, "a read answer is not marked");
  await view.unmount();
  const away = await mount(Viewer, { value: unread, viewing: false });
  await settle();
  assert.equal(seen(), 2, "not looking marks nothing");
  await away.unmount();
  answer = () => undefined;
});

async function openReply(container) {
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "See the reply",
  );
  assert.ok(button, "the card links its reply");
  await act(async () => button.click());
  await settle();
}

test("a question card opens the reply of the turn that asked, exactly", async () => {
  calls.length = 0;
  answer = (method, url) =>
    url.pathname === "/api/agent-sessions/sess_ask/answer"
      ? { text: "## 方案对比\n\n推荐方案二。", at: now }
      : undefined;
  const card = await mount(TurnReplyLink, {
    sessionId: "sess_ask",
    inputId: "in_turn",
  });
  await openReply(card.container);
  const dialog = window.document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /推荐方案二/);
  const read = calls.find((call) => call.path.endsWith("/answer"));
  assert.equal(read.query.get("inputId"), "in_turn");
  assert.equal(read.query.get("at"), null);
  await act(async () =>
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await settle();
  assert.equal(window.document.querySelector('[role="dialog"]'), null);
  await card.unmount();
  answer = () => undefined;
});

test("a reply not written yet says so; a failed read offers a retry", async () => {
  answer = () => undefined;
  const gone = await mount(TurnReplyLink, {
    sessionId: "sess_ask",
    inputId: "in_running",
  });
  await openReply(gone.container);
  assert.match(
    window.document.querySelector('[role="dialog"]').textContent,
    /not available yet/,
  );
  await act(async () =>
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await settle();
  await gone.unmount();

  let failures = 1;
  answer = () =>
    failures-- > 0
      ? new Response("down", { status: 503 })
      : { text: "终于读到了", at: now };
  const flaky = await mount(TurnReplyLink, {
    sessionId: "sess_ask",
    inputId: "in_done",
  });
  await openReply(flaky.container);
  const dialog = window.document.querySelector('[role="dialog"]');
  assert.match(dialog.textContent, /Couldn't load the reply/);
  const retry = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "Retry",
  );
  await act(async () => retry.click());
  await settle();
  assert.match(
    window.document.querySelector('[role="dialog"]').textContent,
    /终于读到了/,
  );
  await act(async () =>
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await settle();
  await flaky.unmount();
  answer = () => undefined;
});
