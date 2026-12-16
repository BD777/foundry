// DEV-422 B4: an item's conversation can start a new item. The parent's
// history says "Started item <title>" and the new item's "Started from
// <title>", each title a link to the other item; a steer's passed-on words
// read as the person's.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const dom = await setupDom({ url: "https://foundry.example/items/pai_parent" });
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { ItemHistory } =
  await import("../src/features/personal-agent/items-history.tsx");

const at = "2026-12-16T08:00:00Z";

function history(item, events) {
  return createElement(ItemHistory, {
    item: {
      id: item,
      text: "Item",
      owner: "assistant",
      status: "open",
      remind: false,
      createdAt: at,
      updatedAt: at,
    },
    sorted: events,
    language: "en",
    t: i18n.getFixedT("en", "personalAgent"),
    workspaces: [],
    workspacesLoaded: true,
  });
}

test("the parent's history links the item its conversation started", async () => {
  const view = await dom.mount(
    history("pai_parent", [
      {
        id: "pie_1",
        itemId: "pai_parent",
        at,
        actor: "assistant",
        kind: "spawned_item",
        detail: {
          relatedItemId: "pai_child",
          title: "Compare the pity counters",
        },
      },
    ]),
  );
  try {
    const link = view.container.querySelector('a[href="/items/pai_child"]');
    assert.ok(link, view.container.innerHTML);
    assert.equal(link.textContent, "Compare the pity counters");
    assert.match(
      view.container.textContent,
      /Started item Compare the pity counters/,
    );
  } finally {
    await view.unmount();
  }
});

test("the new item's history links back to where it came from", async () => {
  const view = await dom.mount(
    history("pai_child", [
      {
        id: "pie_2",
        itemId: "pai_child",
        at,
        actor: "assistant",
        kind: "spawned_from",
        detail: { relatedItemId: "pai_parent", title: "抽卡策略对齐" },
      },
      {
        id: "pie_3",
        itemId: "pai_child",
        at,
        actor: "assistant",
        kind: "steered",
        detail: { quote: "use the morning flight", sessionId: "sess_home" },
      },
    ]),
  );
  try {
    const link = view.container.querySelector('a[href="/items/pai_parent"]');
    assert.ok(link, view.container.innerHTML);
    assert.equal(link.textContent, "抽卡策略对齐");
    assert.match(view.container.textContent, /Started from 抽卡策略对齐/);
    assert.match(
      view.container.textContent,
      /passed on your words: “use the morning flight”/,
    );
  } finally {
    await view.unmount();
  }
});

// PA-30: an item's completion notice shows what it delivered.
test("an item_done notice lists the delivered references", async () => {
  const { NoticeItemCard } =
    await import("../src/features/pending/notice-item-card.tsx");
  const view = await dom.mount(
    createElement(NoticeItemCard, {
      item: {
        id: "pend_done_refs",
        assistantId: "asst_1",
        workspaceId: "ws_home",
        source: "item_done",
        state: "open",
        handler: "person",
        title: "Write the handbook appendix",
        excerpt: "The appendix is in the handbook.",
        note: "The appendix is in the handbook.",
        itemId: "pai_handbook",
        refs: [
          {
            kind: "pr",
            ref: "https://github.com/acme/handbook/pull/7",
            label: "Handbook PR",
          },
          { kind: "session", ref: "sess_writer", label: "Writer session" },
        ],
        createdAt: at,
        updatedAt: at,
      },
      onOpenMessage: () => {},
      pending: { changeState: async () => {} },
      sourceLine: null,
    }),
  );
  try {
    const text = view.container.textContent;
    assert.match(text, /Delivered/);
    assert.match(text, /Handbook PR/);
    assert.match(text, /Writer session/);
  } finally {
    await view.unmount();
  }
});
