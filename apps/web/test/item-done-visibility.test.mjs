// DEV-415: autonomous item completion stays visible to the person in Needs you,
// the Assistant home's Items card, and the originating message's Tracked as item row.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const dom = await setupDom({
  url: "https://foundry.example/assistants/asst_1",
});

const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { trackedItemsByMessage } =
  await import("../src/features/personal-agent/assistant-conversation.tsx");
const { TurnHandoffRows } =
  await import("../src/components/conversation/turn-handoff-rows.tsx");
const { ItemsCard } =
  await import("../src/features/personal-agent/items-card.tsx");
const { NeedsYouSection } =
  await import("../src/features/personal-agent/assistant-side-card.tsx");
const { NoticeItemCard } =
  await import("../src/features/pending/notice-item-card.tsx");
const { groupPendingItems, pendingPrimary } =
  await import("../src/features/pending/pending-model.ts");

test("trackedItemsByMessage carries live status and finished summary onto Tracked as item rows", async () => {
  const byMessage = trackedItemsByMessage(
    [
      {
        id: "pai_limen",
        text: "核实 Limen 是否需要 1-year 授权码",
        owner: "assistant",
        status: "done",
        summary:
          "Limen 不需要单独的 1-year 授权码，对 Claude 只认 setup-token。",
        helpers: [],
        sourceSessionId: "sess_home",
        sourceInputId: "in_1",
      },
      {
        id: "pai_running",
        text: "Deploy blinklet parser",
        owner: "assistant",
        status: "open",
        helpers: [{ sessionId: "sess_h1", status: "running", title: "deploy" }],
        activity: {
          tier: "running",
          reason: "helper_running",
          sessionId: "sess_h1",
        },
        sourceSessionId: "sess_home",
        sourceInputId: "in_2",
      },
    ],
    undefined,
    i18n.getFixedT("en", "personalAgent"),
  );

  const doneRows = byMessage.get("sess_home:in_1");
  assert.equal(doneRows.length, 1);
  assert.equal(doneRows[0].statusText, "Done");
  assert.equal(
    doneRows[0].itemSummary,
    "Limen 不需要单独的 1-year 授权码，对 Claude 只认 setup-token。",
  );

  const runningRows = byMessage.get("sess_home:in_2");
  assert.equal(runningRows[0].statusText, "Helper working");
  assert.equal(runningRows[0].itemSummary, undefined);

  const view = await dom.mount(
    createElement(TurnHandoffRows, { handoffs: [...doneRows, ...runningRows] }),
  );
  try {
    const text = view.container.textContent;
    assert.match(text, /核实 Limen 是否需要 1-year 授权码/);
    assert.match(text, /· Done/);
    assert.match(
      text,
      /Limen 不需要单独的 1-year 授权码，对 Claude 只认 setup-token。/,
    );
    assert.match(text, /Deploy blinklet parser/);
    assert.match(text, /· Helper working/);
  } finally {
    await view.unmount();
  }
});

test("ItemsCard keeps unread finished items visible above the collapsed Finished fold", async () => {
  const now = new Date().toISOString();
  const unreadClosed = {
    id: "pai_unread_done",
    text: "Verify Limen token mode",
    owner: "assistant",
    status: "done",
    summary: "Only setup-token is needed; no 1-year license code.",
    closedAt: now,
    updatedAt: now,
    helpers: [],
  };
  const foldedClosed = {
    id: "pai_seen_done",
    text: "Older finished item",
    owner: "person",
    status: "done",
    summary: "Already acknowledged.",
    closedAt: now,
    updatedAt: now,
    helpers: [],
  };
  const opened = [];
  const view = await dom.mount(
    createElement(ItemsCard, {
      open: { items: [], total: 0 },
      openError: "",
      closed: [unreadClosed, foldedClosed],
      unreadClosedIds: new Set([unreadClosed.id]),
      tasks: [],
      projectName: () => undefined,
      onTick: async () => {},
      onOpenAll: () => {},
      onOpenItem: (id) => opened.push(id),
    }),
  );
  try {
    const text = view.container.textContent;
    assert.match(text, /Verify Limen token mode/);
    assert.match(text, /Only setup-token is needed/);
    assert.match(text, /Finished 1/);
    assert.doesNotMatch(text, /Older finished item/);
    const row = [...view.container.querySelectorAll("button")].find((btn) =>
      btn.textContent.includes("Verify Limen token mode"),
    );
    assert.ok(row, "unread finished item row is clickable above the fold");
    await act(async () => {
      row.click();
    });
    assert.deepEqual(opened, ["pai_unread_done"]);
  } finally {
    await view.unmount();
  }
});

test("item_done pending card groups under assistant, shows conclusion, opens item, and dismisses", async () => {
  const itemDone = {
    id: "pend_done_1",
    assistantId: "asst_1",
    assistantName: "Assistant",
    workspaceId: "ws_home",
    source: "item_done",
    state: "open",
    handler: "person",
    title: "Verify Limen token mode",
    excerpt: "Only setup-token is needed.",
    note: "Only setup-token is needed; browser code#state produces the same setup-token.",
    itemId: "pai_limen",
    itemText: "Verify Limen token mode",
    createdAt: "2026-12-10T07:23:24Z",
    updatedAt: "2026-12-10T07:23:24Z",
  };

  assert.equal(pendingPrimary(itemDone), "none");
  const groups = groupPendingItems(
    [itemDone],
    "open",
    "Untitled",
    "Personal",
    "Assistant",
    "Notices",
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "assistant:asst_1");

  const opened = [];
  const changed = [];
  const cardView = await dom.mount(
    createElement(NoticeItemCard, {
      item: itemDone,
      onOpenMessage: (entry) => opened.push(entry.itemId),
      pending: {
        changeState: async (entry, state) => {
          changed.push([entry.id, state]);
        },
      },
      sourceLine: null,
    }),
  );
  try {
    const text = cardView.container.textContent;
    assert.match(text, /Verify Limen token mode/);
    assert.match(text, /Done/);
    assert.match(text, /browser code#state produces the same setup-token/);
    const openBtn = [...cardView.container.querySelectorAll("button")].find(
      (btn) => btn.textContent.includes("Open item"),
    );
    const gotItBtn = [...cardView.container.querySelectorAll("button")].find(
      (btn) => btn.textContent.includes("Got it"),
    );
    assert.ok(openBtn, "item_done card renders Open item button");
    assert.ok(gotItBtn, "item_done card renders Got it button");
    await act(async () => {
      openBtn.click();
    });
    assert.deepEqual(opened, ["pai_limen"]);
    assert.deepEqual(changed, [["pend_done_1", "dismissed"]]);
    changed.length = 0;
    await act(async () => {
      gotItBtn.click();
    });
    assert.deepEqual(changed, [["pend_done_1", "dismissed"]]);
  } finally {
    await cardView.unmount();
  }

  // NeedsYouSection shows "Done · <excerpt>" rather than repeating the item title.
  const sideView = await dom.mount(
    createElement(NeedsYouSection, {
      count: 1,
      items: [itemDone],
      onOpenItem: () => {},
    }),
  );
  try {
    const text = sideView.container.textContent;
    assert.match(text, /Verify Limen token mode/);
    assert.match(text, /Done · Only setup-token is needed\./);
  } finally {
    await sideView.unmount();
  }
});

test("items from one message say the promise once, on the last card that holds it", () => {
  const from = (id) => ({
    id,
    text: `Item ${id}`,
    owner: "assistant",
    status: "open",
    helpers: [],
    sourceSessionId: "sess_home",
    sourceInputId: "in_1",
  });
  const byMessage = trackedItemsByMessage(
    [from("pai_a"), from("pai_b"), from("pai_c")],
    undefined,
    i18n.getFixedT("en", "personalAgent"),
    { promised: (item) => item.id !== "pai_c" },
  );
  const rows = byMessage.get("sess_home:in_1");
  assert.deepEqual(
    rows.map((row) => Boolean(row.itemPromise)),
    [false, true, false],
  );
});

test("a started helper's row shows its state now, not the one its tool result stated", async () => {
  const { viewHandoff } =
    await import("../src/components/conversation/turn-handoffs.ts");
  // The create_session result said "running" when the call returned.
  const handoff = {
    id: "call_1",
    kind: "create_session",
    sessionId: "sess_helper",
    title: "DEV-426 统计文件数",
    status: "running",
  };
  const rows = (status) => [
    viewHandoff(handoff, {
      session: () => (status ? { status } : undefined),
    }),
  ];
  const view = await dom.mount(
    createElement(TurnHandoffRows, { handoffs: rows("running") }),
  );
  try {
    assert.match(view.container.textContent, /· running/);
    // The helper ends: the same row says so without a reload.
    await view.rerender(
      createElement(TurnHandoffRows, { handoffs: rows("completed") }),
    );
    assert.match(view.container.textContent, /· completed/);
    assert.doesNotMatch(view.container.textContent, /running/);
    // Its state cannot be read: no status, never the stale "running".
    await view.rerender(
      createElement(TurnHandoffRows, { handoffs: rows(undefined) }),
    );
    assert.match(view.container.textContent, /DEV-426 统计文件数/);
    assert.doesNotMatch(view.container.textContent, /running|completed/);
  } finally {
    await view.unmount();
  }
});
