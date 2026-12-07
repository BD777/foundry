// The day boundary is the browser's: pin a zone eight hours from UTC.
process.env.TZ = "Asia/Shanghai";

import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/items",
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { ItemsCard } =
  await import("../src/features/personal-agent/items-card.tsx");
const { ItemsList } =
  await import("../src/features/personal-agent/items-list.tsx");
const { ItemDetail } =
  await import("../src/features/personal-agent/items-detail.tsx");
const { WorkspaceItems } =
  await import("../src/features/personal-agent/workspace-items.tsx");
const { AssistantItemsPage } =
  await import("../src/features/personal-agent/items-page.tsx");
const { ItemsReview } =
  await import("../src/features/personal-agent/items-review.tsx");

// The live reads subscribe to the stream; nothing streams here.
globalThis.EventSource = class {
  addEventListener() {}
  close() {}
};

// Each test that reads the server sets `answer`; the calls are kept.
const calls = [];
let answer = () => undefined;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "https://foundry.example");
  const method = (init.method ?? "GET").toUpperCase();
  calls.push({
    method,
    path: url.pathname,
    query: url.searchParams,
    body: init.body ? JSON.parse(init.body) : undefined,
  });
  const value = answer(method, url);
  return value === undefined
    ? new Response(JSON.stringify({ error: "not found" }), { status: 404 })
    : new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
};

const workspaces = [
  { id: "ws_home", name: "Foundry", kind: "project" },
  { id: "ws_docs", name: "Docs", kind: "project" },
];

// Thursday 2026-10-15 09:00 in Shanghai; "now" for the rows' relative times.
const nowIso = new Date().toISOString();

function item(id, fields = {}) {
  return {
    id,
    intentRevision: 1,
    revision: 1,
    owner: "person",
    text: `item ${id}`,
    remind: false,
    status: "open",
    createdAt: nowIso,
    updatedAt: nowIso,
    helpers: [],
    ...fields,
  };
}

const noop = async () => {};

async function mount(component, props) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(component, props)));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function cardProps(overrides = {}) {
  return {
    open: { items: [], total: 0, offset: 0 },
    openError: "",
    closed: [],
    tasks: [],
    projectName: () => undefined,
    onTick: noop,
    onOpenAll: () => {},
    onOpenItem: () => {},
    ...overrides,
  };
}

test("an empty card says nothing is open and still reaches the full list", async () => {
  const page = await mount(ItemsCard, cardProps());
  const text = page.container.textContent;
  assert.match(text, /Items/);
  assert.match(text, /Nothing open\./);
  assert.match(text, /All/);
  assert.doesNotMatch(text, /Finished \d/);
  await page.unmount();
});

test("a failed read shows its error instead of looking empty", async () => {
  const page = await mount(
    ItemsCard,
    cardProps({ openError: "server unavailable" }),
  );
  const text = page.container.textContent;
  assert.match(text, /Couldn't load items/);
  assert.match(text, /server unavailable/);
  assert.doesNotMatch(text, /Nothing open\./);
  await page.unmount();
});

test("a person's item ticks done; the assistant's running item says whose helper it is", async () => {
  const ticked = [];
  const mine = item("mine", { text: "buy paper", when: "after work" });
  const running = item("ccm", {
    owner: "assistant",
    text: "check the ccm rollout",
    helpers: [
      {
        sessionId: "sess_ccm",
        title: "ccm-omh-integration",
        status: "running",
        readOnly: false,
      },
    ],
  });
  const page = await mount(
    ItemsCard,
    cardProps({
      open: { items: [mine, running], total: 2, offset: 0 },
      onTick: async (_item, done) => ticked.push(done),
    }),
  );
  const text = page.container.textContent;
  assert.match(text, /buy paper/);
  assert.match(text, /Your to-do · after work/);
  assert.match(text, /Assistant working · ccm-omh-integration/);
  const tick = page.container.querySelector(
    'input[type="checkbox"][aria-label="Mark “buy paper” done"]',
  );
  assert.ok(tick, "a person's open item has a real checkbox");
  await act(async () => tick.click());
  assert.deepEqual(ticked, [true]);
  await page.unmount();
});

test("finished items fold under their count; the open list is capped at six rows", async () => {
  const many = Array.from({ length: 8 }, (_, index) =>
    item(`open-${index}`, { text: `open item ${index}` }),
  );
  const page = await mount(
    ItemsCard,
    cardProps({
      open: { items: many, total: 8, offset: 0 },
      closed: [
        item("closed", {
          status: "done",
          text: "shipped it",
          closedAt: nowIso,
        }),
      ],
    }),
  );
  const text = page.container.textContent;
  assert.match(text, /open item 0/);
  assert.match(text, /open item 5/);
  assert.doesNotMatch(text, /open item 6/);
  assert.match(text, /Finished 1/);
  assert.doesNotMatch(text, /shipped it/, "the fold starts closed");
  const fold = [...page.container.querySelectorAll("button")].find((button) =>
    /Finished 1/.test(button.textContent),
  );
  await act(async () => fold.click());
  assert.match(page.container.textContent, /shipped it/);
  await page.unmount();
});

test("a helper without an item shows apart; one of an item stays on the item", async () => {
  const linked = item("linked", {
    owner: "assistant",
    helpers: [{ sessionId: "sess_linked", status: "running", readOnly: false }],
  });
  const page = await mount(
    ItemsCard,
    cardProps({
      open: { items: [linked], total: 1, offset: 0 },
      tasks: [
        {
          id: "task_linked",
          conversationSessionId: "sess_conv",
          sessionId: "sess_linked",
          workspaceId: "ws_1",
          title: "linked helper",
          status: "running",
          readOnly: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: "task_free",
          conversationSessionId: "sess_conv",
          sessionId: "sess_free",
          workspaceId: "ws_1",
          title: "free helper",
          status: "running",
          readOnly: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      projectName: () => "foundry",
    }),
  );
  const text = page.container.textContent;
  assert.match(text, /free helper/);
  assert.match(text, /In “foundry”/);
  assert.doesNotMatch(text, /Other work finished/, "nothing ended to fold");
  assert.equal(
    text.split("linked helper").length - 1,
    0,
    "the helper of an item is not listed apart",
  );
  await page.unmount();
});

test("each item row names its state in both the lead and the visible words", async () => {
  const withHelper = (status) => ({
    owner: "assistant",
    helpers: [{ sessionId: `sess_${status}`, status, readOnly: false }],
  });
  const cases = [
    ["buy paper", {}, "Your to-do", 'input[aria-description="Your to-do"]'],
    [
      "confirm date",
      withHelper("asking"),
      "Waiting on you: 1",
      ".lucide-circle-help",
    ],
    [
      "check rollout",
      withHelper("running"),
      "Assistant working",
      ".lucide-loader-circle",
    ],
    [
      "write notes",
      withHelper("queued"),
      "Waiting its turn",
      ".lucide-loader-circle",
    ],
    [
      "keep digest",
      { owner: "assistant" },
      "Assistant's · nothing running",
      ".lucide-circle-pause",
    ],
    ["send digest", { status: "done" }, "Done", ".lucide-check"],
    ["print digest", { status: "dropped" }, "Not doing it", ".lucide-minus"],
  ];
  const page = await mount(ItemsList, {
    items: cases.map(([text, fields], index) =>
      item(String(index), { text, ...fields }),
    ),
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  for (const [title, , words, icon] of cases) {
    const row = page.container.querySelector(`button[title="${title}"]`);
    assert.equal(row.querySelector("em").textContent, words, title);
    const lead = row.previousElementSibling;
    assert.ok(lead.querySelector(icon), title);
    if (lead.getAttribute("role") === "img")
      assert.equal(lead.getAttribute("aria-label"), words, title);
  }
  await page.unmount();
});

test("the list groups by day and marks the selected row", async () => {
  const page = await mount(ItemsList, {
    items: [item("a", { text: "today item" })],
    workspaces,
    selectedItemId: "a",
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  assert.match(page.container.textContent, /Today/);
  assert.match(page.container.textContent, /today item/);
  const row = page.container.querySelector('[data-selected="true"]');
  assert.ok(row, "the selected item is marked");
  assert.match(row.textContent, /today item/);
  await page.unmount();
});

test("an empty list says so, and says when a filter is why", async () => {
  for (const [narrowed, body] of [
    [false, /What you or the assistant decide to follow up on/],
    [true, /Nothing matches this tab, workspace or search/],
  ]) {
    const page = await mount(ItemsList, {
      items: [],
      narrowed,
      workspaces,
      busyId: "",
      onOpen: () => {},
      onTick: () => {},
    });
    const empty = page.container.querySelector('[role="status"]');
    assert.ok(empty, "the empty list is announced");
    assert.match(empty.textContent, /No items here/);
    assert.match(empty.textContent, body);
    await page.unmount();
  }
});

test("a channel item names who asked on its detail line, not in a chip", async () => {
  const page = await mount(ItemsList, {
    items: [
      item("chan", {
        text: "reply to Alex",
        origin: { kind: "channel", name: "Feishu", requester: "Alex" },
      }),
    ],
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  const row = page.container.querySelector("[data-selected]");
  assert.match(row.textContent, /Your to-do · Feishu · Alex/);
  assert.equal(page.container.querySelector(".fdy-badge"), null);
  await page.unmount();
});

test("an empty review says so and its actions are disabled with the reason", async () => {
  const page = await mount(ItemsReview, {
    report: {
      from: "2026-11-01T00:00:00Z",
      to: "2026-11-02T00:00:00Z",
      counts: { done: 0, new: 0, movedForward: 0, dropped: 0 },
      groups: [],
    },
    error: "",
    rangeLabel: "Today",
    periodLabel: "Today",
    busyId: "",
    workspaces,
    onOpen: () => {},
    onTick: () => {},
    onAsked: () => {},
  });
  const empty = page.container.querySelector('[role="status"]');
  assert.ok(empty, "the empty range is announced");
  assert.match(empty.textContent, /No items in this range/);
  for (const name of ["Copy as Markdown", "Ask the assistant to write it up"]) {
    const button = [...page.container.querySelectorAll("button")].find(
      (entry) => entry.textContent.trim() === name,
    );
    assert.ok(button?.disabled, `${name} is disabled`);
    assert.equal(
      button.parentElement.getAttribute("tabindex"),
      "0",
      `${name}'s reason is reachable by hover and focus`,
    );
  }
  await page.unmount();
});

test("review is a list tab with actionable rows and the only date range", async () => {
  const waiting = item("waiting", {
    owner: "assistant",
    text: "Confirm the handover schedule",
    needsYou: [
      { id: "ask-1", kind: "question" },
      { id: "ask-2", kind: "question" },
    ],
    summary:
      "Private drafting notes from /tmp/review-plan.md and sess_internal",
  });
  const open = item("still-open", { text: "Prepare the handouts" });
  const helperQuestion = item("helper-question", {
    owner: "assistant",
    text: "Choose the handout format",
    helpers: [{ sessionId: "sess_ask", status: "asking", readOnly: false }],
  });
  const done = item("done", { status: "done", text: "Book the meeting room" });
  calls.length = 0;
  answer = (method, url) => {
    if (method === "POST" && url.pathname === "/api/personal-agent/inbox")
      return {};
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [], total: 0, offset: 0 };
    if (url.pathname === "/api/personal-agent/items/report")
      return {
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        counts: { done: 1, new: 1, movedForward: 2, dropped: 0 },
        groups: [
          { kind: "done", items: [done] },
          { kind: "new", items: [open] },
          { kind: "movedForward", items: [waiting, helperQuestion] },
          { kind: "dropped", items: [] },
        ],
      };
    return undefined;
  };
  const selected = [];
  let openedAssistant = false;
  const page = await mount(AssistantItemsPage, {
    onSelectItem: (id) => selected.push(id),
    onOpenAssistant: () => {
      openedAssistant = true;
    },
    workspaces,
  });
  const view = (name) =>
    [...page.container.querySelectorAll('[role="radio"]')].find(
      (button) => button.textContent === name,
    );
  try {
    for (const [tab, value] of [
      ["Finished", "finished"],
      ["Archived", "archived"],
    ]) {
      await act(async () => view(tab).click());
      const read = calls.findLast(
        (call) => call.path === "/api/personal-agent/items",
      );
      assert.equal(read.query.get("view"), value);
      assert.equal(read.query.has("from") || read.query.has("to"), false);
      assert.equal(
        Boolean(page.container.querySelector('[aria-label^="Time range"]')),
        false,
      );
    }
    await act(async () => view("Review").click());
    const text = page.container.textContent;
    assert.match(text, /This week: 1 done · 1 new · 2 moved forward/);
    assert.match(text, /Finished, added or moved forward in this period/);
    assert.deepEqual(
      [...page.container.querySelectorAll("section[aria-label]")].map((el) =>
        el.getAttribute("aria-label"),
      ),
      ["Done", "New", "Moved forward"],
    );
    assert.match(text, /Moved forward · 2.*Waiting on you: 2/s);
    assert.ok(
      page.container.querySelector(
        'section[aria-label="Moved forward"] button[title="Choose the handout format"]',
      ),
    );
    assert.doesNotMatch(
      text,
      /Private drafting notes|review-plan\.md|sess_internal/,
    );
    assert.equal(
      Boolean(page.container.querySelector('input[type="search"]')),
      false,
    );
    const waitingRow = page.container.querySelector(
      'button[title="Confirm the handover schedule"]',
    );
    await act(async () => waitingRow.click());
    assert.deepEqual(selected, [waiting.id]);
    const reportRead = calls.findLast((call) =>
      call.path.endsWith("/items/report"),
    );
    assert.ok(reportRead.query.get("from") && reportRead.query.get("to"));
    const action = (name) =>
      [...page.container.querySelectorAll("button")].find(
        (button) => button.textContent.trim() === name,
      );
    await act(async () => action("Copy as Markdown").click());
    const markdown = await navigator.clipboard.readText();
    assert.match(
      markdown,
      /## Done \(1\)[\s\S]+## New \(1\)[\s\S]+## Moved forward \(2\)/,
    );
    assert.doesNotMatch(markdown, /## (Waiting on you|Not doing)/);
    await act(async () => action("Ask the assistant to write it up").click());
    const request = calls.findLast(({ method }) => method === "POST");
    assert.equal(
      request.body.text.split("\n\n").slice(1).join("\n\n"),
      markdown,
    );
    assert.equal(openedAssistant, true);
  } finally {
    await page.unmount();
  }
});

test("the detail shows its plan and its helper opens in a new tab", async () => {
  const detail = {
    item: item("detail", {
      owner: "assistant",
      text: "ship the items page",
      origin: { kind: "channel", name: "OpenLark", requester: "Zhang" },
      quote: "please ship it",
      plan: {
        mode: "record",
        progress: "working",
        nextAction: "wait for review",
        route: {
          kind: "existing",
          reason: "the foundry project",
          needsClarification: false,
        },
      },
      helpers: [
        {
          sessionId: "sess_helper",
          workspaceId: "ws_1",
          title: "items page",
          project: "foundry",
          status: "running",
          readOnly: false,
          startedAt: nowIso,
        },
      ],
    }),
    events: [
      {
        id: "e1",
        itemId: "detail",
        at: nowIso,
        actor: "assistant",
        kind: "helper_started",
        detail: { title: "items page", sessionId: "sess_helper" },
      },
    ],
  };
  const page = await mount(ItemDetail, {
    assistantId: "asst_1",
    detail,
    onOpenAssistant: () => {},
    items: [],
    operations: [],
    workspaces: [],
    onChanged: noop,
    onDeleted: () => {},
  });
  assert.match(page.container.textContent, /Purposeship the items page/);
  assert.doesNotMatch(
    page.container.textContent,
    /please ship it|the foundry project/,
  );
  assert.ok(
    ![...page.container.querySelectorAll("button")].some(
      (node) => node.textContent === "Complete",
    ),
  );
  const fields = [...page.container.querySelectorAll("dt")].map((label) => [
    label.textContent,
    label.nextElementSibling?.textContent,
  ]);
  assert.deepEqual(fields.slice(-2), [
    ["Progress", "In progress"],
    ["Next", "wait for review"],
  ]);
  let dialog = await openDetailDialog(page.container, "Full item details");
  assert.match(dialog.textContent, /OpenLark · Zhang|Assistant · OpenLark/);
  assert.match(dialog.textContent, /please ship it/);
  assert.match(dialog.textContent, /the foundry project/);
  await closeDetailDialog(dialog);
  dialog = await openDetailDialog(page.container, /^Sessions/);
  const helperLink = dialog.querySelector('a[href*="sess_helper"]');
  assert.ok(helperLink, "the helper links to its chat");
  assert.equal(helperLink.getAttribute("target"), "_blank");
  await closeDetailDialog(dialog);

  await page.unmount();
});

test("pending rows open a wide dialog and keep the exact reply draft across closing and remount", async () => {
  const { ItemPendingCards } =
    await import("../src/features/pending/item-pending-cards.tsx");
  const reason = "Can we run the comparison?\nUse the isolated workspace.";
  const waiting = item("waiting");
  const wait = {
    id: "pending_wait",
    itemId: waiting.id,
    source: "item_wait",
    state: "open",
    title: "Can we run…",
    excerpt: "Can we run…",
    itemWaitText: reason,
    workspaceId: "ws_home",
    occurrences: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const replies = [];
  const props = {
    drafts: new Map(),
    item: waiting,
    onChanged: noop,
    onOpenSource: () => {},
    pending: {
      list: {
        items: [
          wait,
          {
            ...wait,
            id: "approval",
            source: "question",
            sessionId: "sess_comparison",
            sessionTitle: "Review the comparison",
            sessionWorkspaceId: "ws_source",
            itemText: waiting.text,
            approval: true,
            itemWaitText: undefined,
            title: "Allow the comparison?",
            excerpt: "Allow the comparison?",
          },
          {
            ...wait,
            id: "notice",
            source: "notice",
            title: "Ready to review",
          },
          { ...wait, id: "other", itemId: "other" },
        ],
      },
      reply: async (entry, text) => replies.push([entry.id, text]),
    },
  };
  let page = await mount(ItemPendingCards, props);
  assert.match(
    page.container.querySelector("h3").textContent,
    /Needs you \(2\)/,
  );
  assert.equal(page.container.querySelectorAll("article").length, 0);
  assert.equal(
    page.container.querySelectorAll('button[aria-haspopup="dialog"]').length,
    3,
  );
  const source = page.container.querySelector(
    'a[href="/chats/sess_comparison?workspace=ws_source"]',
  );
  assert.equal(source.textContent, "Conversation: Review the comparison");
  assert.equal(source.title, "Review the comparison");
  assert.equal(source.closest("button"), null);
  assert.equal(page.container.querySelector('a[href^="/items/"]'), null);
  let dialog = await openDetailDialog(page.container, /^Can we run/);
  assert.equal(page.container.querySelectorAll("article").length, 0);
  assert.ok(dialog.querySelector('article button[aria-haspopup="menu"]'));
  assert.equal(dialog.querySelector("[data-clamped]").textContent, reason);
  const link = page.container.querySelector(
    'a[href="/pending?item=pending_wait"]',
  );
  assert.ok(link);
  assert.equal(link.getAttribute("target"), null);
  const reply = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent.trim() === "Reply…",
  );
  assert.ok(reply);
  await act(async () => reply.click());
  const input = dialog.querySelector("textarea");
  await act(async () => {
    input.value = "Use the isolated workspace.";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await closeDetailDialog(dialog);
  dialog = await openDetailDialog(page.container, /^Allow the comparison/);
  assert.match(
    dialog.querySelector("article").textContent,
    /Allow the comparison/,
  );
  assert.equal(
    dialog.querySelector('a[href="/chats/sess_comparison?workspace=ws_source"]')
      .textContent,
    "Conversation: Review the comparison",
  );
  assert.equal(dialog.querySelector('a[href^="/items/"]'), null);
  await closeDetailDialog(dialog);
  dialog = await openDetailDialog(page.container, /^Can we run/);
  assert.equal(
    dialog.querySelector("textarea").value,
    "Use the isolated workspace.",
  );
  await page.unmount();

  page = await mount(ItemPendingCards, props);
  dialog = await openDetailDialog(page.container, /^Can we run/);
  assert.equal(
    dialog.querySelector("textarea").value,
    "Use the isolated workspace.",
  );
  const send = dialog.querySelector('button[aria-label="Send"]');
  assert.ok(send);
  await act(async () => send.click());
  assert.deepEqual(replies, [["pending_wait", "Use the isolated workspace."]]);
  await page.unmount();
});

test("the timeline says what an item waited on the person for and their answer, in their words", async () => {
  const detail = {
    item: item("waits", { text: "rerun the batch" }),
    events: [
      {
        id: "e1",
        itemId: "waits",
        at: nowIso,
        actor: "foundry",
        kind: "needs_you_opened",
        detail: { needsYouId: "pnd_1", title: "Batch A or batch B?" },
      },
      {
        id: "e2",
        itemId: "waits",
        at: nowIso,
        actor: "person",
        kind: "needs_you_answered",
        detail: { needsYouId: "pnd_1", quote: "Batch A" },
      },
    ],
  };
  const page = await mount(ItemDetail, {
    assistantId: "asst_1",
    detail,
    onOpenAssistant: () => {},
    items: [],
    operations: [],
    workspaces: [],
    onChanged: noop,
    onDeleted: () => {},
  });
  assert.doesNotMatch(page.container.textContent, /Batch A/);
  const dialog = await openDetailDialog(page.container, /^History/);
  assert.match(dialog.textContent, /Waiting for you: Batch A or batch B\?/);
  assert.match(dialog.textContent, /You answered: “Batch A”/);
  assert.ok(dialog.querySelectorAll("ol > li").length >= 2);
  await page.unmount();
});

test("a selected item that failed to load says so", async () => {
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? { items: [], total: 0, offset: 0 }
      : undefined;
  const page = await mount(AssistantItemsPage, {
    selectedItemId: "missing",
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  assert.match(page.container.textContent, /Couldn't load this item/);
  assert.match(page.container.textContent, /not found/);
  await page.unmount();
});

test("a row names the workspace an item lives in; the inbox goes unsaid", async () => {
  const page = await mount(ItemsList, {
    items: [
      item("home", { text: "lives in foundry", homeWorkspaceId: "ws_home" }),
      item("inbox", { text: "lives in the inbox" }),
    ],
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  const rows = [...page.container.querySelectorAll("[data-selected]")];
  const home = rows.find((row) => /lives in foundry/.test(row.textContent));
  const inbox = rows.find((row) => /lives in the inbox/.test(row.textContent));
  assert.match(home.textContent, /Foundry/);
  assert.doesNotMatch(inbox.textContent, /Assistant's inbox/);
  await page.unmount();
});

async function openDetailDialog(container, title) {
  const button = [
    ...container.querySelectorAll('button[aria-haspopup="dialog"]'),
  ].find((node) =>
    typeof title === "string"
      ? node.textContent.trim() === title
      : title.test(node.textContent),
  );
  assert.ok(button, String(title));
  await act(async () => button.click());
  const dialog = window.document.querySelector("[role=dialog]");
  assert.ok(dialog);
  return dialog;
}

async function closeDetailDialog(dialog) {
  const close = dialog.querySelector('button[aria-label^="Close "]');
  assert.ok(close);
  await act(async () => close.click());
}

function detailProps(detail) {
  return {
    assistantId: "asst_1",
    detail,
    onOpenAssistant: () => {},
    items: [],
    operations: [],
    workspaces,
    workspacesLoaded: true,
    onChanged: noop,
    onDeleted: () => {},
  };
}

// The header menu's labels, opened the way the keyboard opens it.
async function openMenu(container, name) {
  const trigger = container.querySelector(
    `button[aria-label="More actions for “${name}”"]`,
  );
  assert.ok(trigger, "the item has a more-actions menu");
  await act(async () =>
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  return [...window.document.querySelectorAll("[role=menuitem]")];
}

// RowMenu dispatches its action when Radix restores focus after unmount.
async function selectMenuItem(menu, label, container, selector) {
  const option = menu.find((entry) => entry.textContent === label);
  assert.ok(option, `the menu offers ${label}`);
  await act(async () => option.click());
  const deadline = Date.now() + 2000;
  do {
    const result = container.querySelector(selector);
    if (result) return result;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  } while (Date.now() < deadline);
  assert.fail(`${label} did not render ${selector} after the menu closed`);
}

test("the status line says where the item lives and which chat follows it; its home changes from the menu", async () => {
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/agent-sessions/sess_holder/link"
      ? { id: "sess_holder", workspaceId: "ws_home", title: "Ledger web" }
      : undefined;
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const detail = {
    item: item("lives", {
      text: "item ledger",
      homeWorkspaceId: "ws_home",
      touches: ["ws_docs", "ws_gone"],
      holderSessionId: "sess_holder",
    }),
    events: [
      {
        id: "e1",
        itemId: "lives",
        at: at(4),
        actor: "person",
        kind: "rehomed",
        detail: { to: "ws_home" },
      },
      {
        id: "e2",
        itemId: "lives",
        at: at(3),
        actor: "session",
        kind: "claimed",
        detail: { sessionId: "sess_holder" },
      },
      {
        id: "e3",
        itemId: "lives",
        at: at(2),
        actor: "session",
        kind: "claimed",
        detail: { sessionId: "sess_holder", from: "sess_old" },
      },
      {
        id: "e4",
        itemId: "lives",
        at: at(1),
        actor: "session",
        kind: "released",
        detail: { sessionId: "sess_old" },
      },
    ],
  };
  const loading = await mount(ItemDetail, {
    ...detailProps(detail),
    workspaces: [],
    workspacesLoaded: false,
  });
  assert.doesNotMatch(
    loading.container.textContent,
    /A workspace you can't see/,
  );
  await loading.unmount();

  const page = await mount(ItemDetail, detailProps(detail));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const text = page.container.textContent;
  const home = page.container.querySelector(
    'a[href="/workspace?workspace=ws_home"]',
  );
  assert.ok(home, "the home links to its workspace");
  assert.equal(home.textContent, "Foundry");
  assert.ok(
    page.container.querySelector('a[href="/workspace?workspace=ws_docs"]'),
  );
  assert.match(text, /A workspace you can't see/);
  assert.doesNotMatch(text, /ws_gone|sess_holder|sess_old/);
  const holder = page.container.querySelector(
    'a[href="/chats/sess_holder?workspace=ws_home"]',
  );
  assert.ok(holder, "the chat that follows the item links to it");
  assert.equal(holder.textContent, "Following");
  const history = await openDetailDialog(page.container, /^History/);
  assert.match(history.textContent, /Workspace: Assistant's inbox → Foundry/);
  assert.match(history.textContent, /A chat started following it/);
  assert.match(history.textContent, /Another chat took it over/);
  assert.match(history.textContent, /The chat stopped following it/);
  await closeDetailDialog(history);
  const menu = await openMenu(page.container, "item ledger");
  await selectMenuItem(
    menu,
    "Change workspace",
    page.container,
    '[aria-label^="Choose the workspace"]',
  );
  await page.unmount();
});

test("closed items keep their status and omit the current following label", async () => {
  const closed = ["done", "dropped"].map((status) =>
    item(status, {
      status,
      closedAt: nowIso,
      holderSessionId: "sess_previous_holder",
    }),
  );
  const list = await mount(ItemsList, {
    items: closed,
    workspaces,
    busyId: "",
    onOpen() {},
    onTick() {},
  });
  try {
    for (const [entry, label] of [
      [closed[0], "Done"],
      [closed[1], "Not doing it"],
    ]) {
      const row = list.container.querySelector(`button[title="${entry.text}"]`);
      assert.match(row.textContent, new RegExp(label));
      assert.doesNotMatch(row.textContent, /Following/);
      const page = await mount(
        ItemDetail,
        detailProps({ item: entry, events: [] }),
      );
      try {
        assert.match(page.container.textContent, new RegExp(label));
        assert.doesNotMatch(page.container.textContent, /Following/);
        const menu = await openMenu(page.container, entry.text);
        assert.ok(
          !menu.some((option) => option.textContent === "Change workspace"),
        );
      } finally {
        await page.unmount();
      }
    }
  } finally {
    await list.unmount();
  }
});

test("the person's own item shows its words, not empty sections", async () => {
  const page = await mount(
    ItemDetail,
    detailProps({
      item: item("mine", {
        text: "收拾工位",
        quote: "去公司收拾工位上的东西",
        origin: { kind: "web" },
        when: "今天下班前",
      }),
      events: [
        {
          id: "e1",
          itemId: "mine",
          at: nowIso,
          actor: "person",
          kind: "created",
        },
      ],
    }),
  );
  const text = page.container.textContent;
  assert.match(text, /Your to-do\W*今天下班前/);
  assert.doesNotMatch(text, /去公司收拾工位上的东西/);
  const dialog = await openDetailDialog(page.container, "Full item details");
  assert.equal(
    dialog.querySelector("blockquote")?.textContent,
    "去公司收拾工位上的东西",
  );
  assert.doesNotMatch(dialog.textContent, /\bWeb\b/);
  await page.unmount();
});

test("an assistant item nobody has started offers to start it; its history folds", async () => {
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const page = await mount(
    ItemDetail,
    detailProps({
      item: item("waiting", { owner: "assistant", text: "check the batch" }),
      events: [
        {
          id: "e1",
          itemId: "waiting",
          at: at(60),
          actor: "person",
          kind: "created",
        },
        {
          id: "e2",
          itemId: "waiting",
          at: at(5),
          actor: "assistant",
          kind: "summary_updated",
        },
      ],
    }),
  );
  const text = page.container.textContent;
  assert.match(text, /The assistant hasn't started on it yet\./);
  assert.ok(
    [...page.container.querySelectorAll("button")].some(
      (button) => button.textContent === "Ask the assistant to continue",
    ),
    "the not-started item offers to ask the assistant",
  );
  assert.match(text, /History \(2\)/);
  assert.equal(window.document.querySelector("[role=dialog]") !== null, false);
  await page.unmount();
});

test("a workspace lists its open items: those living here apart from those touching it", async () => {
  calls.length = 0;
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? {
          items: [
            item("mine", { text: "lives here", homeWorkspaceId: "ws_home" }),
            item("theirs", {
              text: "helper ran here",
              homeWorkspaceId: "ws_docs",
              touches: ["ws_home"],
            }),
            item("inbox", { text: "from the inbox", touches: ["ws_home"] }),
          ],
          total: 3,
          offset: 0,
        }
      : undefined;
  const opened = [];
  const page = await mount(WorkspaceItems, {
    workspaceId: "ws_home",
    workspaces,
    onOpenItem: (itemId) => opened.push(itemId),
    onOpenAll: () => opened.push("all"),
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const read = calls.find((call) => call.path === "/api/personal-agent/items");
  assert.equal(read.query.get("workspace"), "ws_home");
  assert.equal(read.query.get("view"), "open");
  const [here, touching] = page.container.querySelectorAll("section");
  assert.equal(here.getAttribute("aria-label"), "Belongs here");
  assert.match(here.textContent, /lives here/);
  assert.doesNotMatch(here.textContent, /helper ran here/);
  assert.equal(touching.getAttribute("aria-label"), "Touches here");
  assert.match(touching.textContent, /helper ran here.*Docs/);
  assert.match(touching.textContent, /from the inbox.*Assistant's inbox/);
  await act(async () => here.querySelector("button").click());
  assert.deepEqual(opened, ["mine"]);
  await page.unmount();
});

test("the overview's ten rows go first to items living here, the rest to those touching it", async () => {
  calls.length = 0;
  // Newest first: twelve touching items, then four living here.
  const touchingItems = Array.from({ length: 12 }, (_, index) =>
    item(`touch${index}`, {
      text: `touching ${index}`,
      homeWorkspaceId: "ws_docs",
      touches: ["ws_home"],
    }),
  );
  const homeItems = Array.from({ length: 4 }, (_, index) =>
    item(`home${index}`, { text: `home ${index}`, homeWorkspaceId: "ws_home" }),
  );
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? { items: [...touchingItems, ...homeItems], total: 16, offset: 0 }
      : undefined;
  const page = await mount(WorkspaceItems, {
    workspaceId: "ws_home",
    workspaces,
    onOpenItem() {},
    onOpenAll() {},
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const [here, touching] = page.container.querySelectorAll("section");
  assert.equal(here.querySelectorAll("button").length, 4, "every item here");
  assert.equal(
    touching.querySelectorAll("button").length,
    6,
    "the rest of ten",
  );
  assert.match(touching.textContent, /touching 0/);
  assert.doesNotMatch(touching.textContent, /touching 6/);
  assert.match(page.container.textContent, /6 more on the items page/);
  await page.unmount();
});

test("a selected item opens its conversation with the full title available", async () => {
  const selected = item("conversation", {
    text: "整理十二月发布准备：验收报名页面、组队流程以及最后一轮反馈的归档和后续工作",
  });
  const assistantId = "asst_items";
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [selected], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/conversation"))
      return { assistantId, item: selected, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return { agent: { id: assistantId, workspaceId: "ws_items" } };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    if (
      url.pathname === "/api/agent-sessions" ||
      url.pathname.startsWith(`/api/assistants/${assistantId}/`)
    )
      return [];
    return undefined;
  };
  const page = await mount(AssistantItemsPage, {
    selectedItemId: selected.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  const chat = page.container.querySelector('[aria-label="Item conversation"]');
  assert.equal(chat.querySelector("h2").title, selected.text);
  assert.match(chat.textContent, /Start a conversation about this item/);
  assert.equal(
    chat.querySelector("button[aria-expanded]").textContent,
    "Details",
  );
  assert.equal(page.container.querySelector("article"), null);
  await page.unmount();
  const archived = {
    ...selected,
    status: "done",
    closedAt: nowIso,
    archivedAt: nowIso,
  };
  const openAnswer = answer;
  answer = (method, url) =>
    method === "GET" && url.pathname.endsWith("/items/conversation")
      ? { assistantId, item: archived, events: [] }
      : openAnswer(method, url);
  calls.length = 0;
  const archivedPage = await mount(AssistantItemsPage, {
    selectedItemId: archived.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  assert.ok(
    calls.some(
      ({ path, query }) =>
        path === "/api/agent-sessions" && query.get("archived") === "include",
    ),
    "archived item history includes its archived sessions",
  );
  const archivedChat = archivedPage.container.querySelector(
    '[aria-label="Item conversation"]',
  );
  assert.equal(
    archivedChat.querySelector("textarea"),
    null,
    "archived chat is read-only",
  );
  await archivedPage.unmount();
});

test("item sheets start closed and never change the saved column preference", async () => {
  const items = [item("first"), item("second")];
  const assistantId = "asst_items";
  const storageKey = "foundry:items:details-column-open";
  const width = window.innerWidth;
  window.localStorage.removeItem(storageKey);
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items, total: items.length, offset: 0 };
    const selected = items.find((entry) =>
      url.pathname.endsWith(`/items/${entry.id}`),
    );
    if (selected) return { assistantId, item: selected, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return { agent: { id: assistantId, workspaceId: "ws_items" } };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    return [];
  };

  let page;
  const openItem = async (selectedItemId, viewport) => {
    await page?.unmount();
    window.happyDOM.setViewport({ width: viewport });
    page = await mount(AssistantItemsPage, {
      selectedItemId,
      onSelectItem() {},
      onOpenAssistant() {},
      workspaces,
    });
    return [...page.container.querySelectorAll("header button")].find(
      (button) => button.textContent === "Details",
    );
  };

  try {
    const narrow = await openItem("first", 1200);
    assert.equal(narrow.getAttribute("aria-expanded"), "false");
    await act(async () => narrow.click());
    assert.equal(narrow.getAttribute("aria-expanded"), "true");
    const close = window.document.querySelector(
      '[role="dialog"] button[aria-label="Close Details"]',
    );
    assert.ok(close, "the sheet has a close button");
    await act(async () => close.click());

    const wide = await openItem("first", 1500);
    assert.equal(wide.getAttribute("aria-expanded"), "true");
    await act(async () => wide.click());
    assert.equal(window.localStorage.getItem(storageKey), "false");

    const mobile = await openItem("first", 390);
    await act(async () => mobile.click());
    assert.equal(mobile.getAttribute("aria-expanded"), "true");
    assert.equal(window.localStorage.getItem(storageKey), "false");

    const next = await openItem("second", 390);
    assert.equal(next.getAttribute("aria-expanded"), "false");
    const wideAgain = await openItem("second", 1500);
    assert.equal(wideAgain.getAttribute("aria-expanded"), "false");
  } finally {
    await page?.unmount();
    window.happyDOM.setViewport({ width });
    window.localStorage.removeItem(storageKey);
  }
});

test("a selected item without an assistant keeps its details in the main pane", async () => {
  const selected = item("unassigned", { summary: "Confirm the room booking." });
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [selected], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/unassigned"))
      return { item: selected, events: [] };
    return undefined;
  };
  const page = await mount(AssistantItemsPage, {
    selectedItemId: selected.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  const chat = page.container.querySelector('[aria-label="Item conversation"]');
  assert.match(chat.textContent, /Set up your assistant/);
  assert.match(
    chat.querySelector("article").textContent,
    /Confirm the room booking/,
  );
  assert.equal(
    chat.querySelector(":scope > header button[aria-expanded]"),
    null,
  );
  assert.equal(
    chat.querySelector("article h2"),
    null,
    "the title belongs in the pane header",
  );
  const menu = await openMenu(chat, selected.text);
  const editor = await selectMenuItem(
    menu,
    "Edit title",
    chat,
    'input[aria-label="Title"]',
  );
  assert.equal(editor.value, selected.text);
  await page.unmount();
});

test("the items page filters by workspace or the inbox: read from the URL once, written back on change", async () => {
  calls.length = 0;
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? { items: [], total: 0, offset: 0 }
      : undefined;
  window.history.replaceState(null, "", "/items?workspace=ws_home&in=inbox");
  const page = await mount(AssistantItemsPage, {
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const reads = () =>
    calls.filter((call) => call.path === "/api/personal-agent/items");
  assert.equal(reads().at(-1).query.get("inbox"), "true");
  assert.equal(reads().at(-1).query.get("workspace"), null);
  const trigger = page.container.querySelector(
    'button[aria-label^="Filter by workspace"]',
  );
  assert.equal(
    trigger.getAttribute("aria-label"),
    "Filter by workspace: Assistant's inbox",
  );

  await act(() =>
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  const options = [
    ...window.document.querySelectorAll("[role=menu] [role=menuitemradio]"),
  ];
  assert.deepEqual(
    options.map((option) => option.textContent),
    ["All", "Assistant's inbox", "Foundry", "Docs"],
  );
  await act(() => options[3].click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(reads().at(-1).query.get("workspace"), "ws_docs");
  assert.equal(reads().at(-1).query.get("inbox"), null);
  // The filter writes the URL; the active workspace stays as it was.
  const params = new URLSearchParams(window.location.search);
  assert.equal(params.get("in"), "ws_docs");
  assert.equal(params.get("workspace"), "ws_home");
  // A later URL change does not drive the filter back.
  window.history.replaceState(null, "", "/items?in=inbox");
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(trigger.getAttribute("aria-label"), "Filter by workspace: Docs");
  await page.unmount();
  window.history.replaceState(null, "", "/items");
});

test("before the workspaces are read, a workspace not in the list is not yet called one you can't see", async () => {
  const rowsOf = async (workspacesLoaded) => {
    const page = await mount(ItemsList, {
      items: [item("far", { text: "lives far", homeWorkspaceId: "ws_far" })],
      workspaces: [],
      workspacesLoaded,
      busyId: "",
      onOpen: () => {},
      onTick: () => {},
    });
    const text = page.container.textContent;
    await page.unmount();
    return text;
  };
  assert.doesNotMatch(await rowsOf(false), /can't see/);
  assert.match(await rowsOf(true), /A workspace you can't see/);

  calls.length = 0;
  answer = (method, url) =>
    method === "GET" && url.pathname === "/api/personal-agent/items"
      ? { items: [], total: 0, offset: 0 }
      : undefined;
  window.history.replaceState(null, "", "/items?in=ws_far");
  const props = {
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces: [],
    workspacesLoaded: false,
  };
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(AssistantItemsPage, props)));
  const trigger = () =>
    container.querySelector('button[aria-label^="Filter by workspace"]');
  assert.equal(
    trigger().getAttribute("aria-label"),
    "Filter by workspace: Loading…",
  );
  // Read: one the list does not hold is one the person cannot see.
  await act(async () =>
    root.render(
      createElement(AssistantItemsPage, { ...props, workspacesLoaded: true }),
    ),
  );
  assert.equal(
    trigger().getAttribute("aria-label"),
    "Filter by workspace: A workspace you can't see",
  );
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/items");
});

test("an item shows what waits on the person: a count on its row, the entries in its detail", async () => {
  const waiting = item("waiting", {
    owner: "assistant",
    text: "renew the passport",
    needsYou: [
      {
        id: "pnd_1",
        source: "question",
        title: "Which photo should I use?",
        sessionId: "sess_1",
        createdAt: nowIso,
      },
      {
        id: "pnd_2",
        source: "turn_failed",
        title: "Not logged in",
        sessionId: "sess_2",
        createdAt: nowIso,
      },
    ],
  });
  const list = await mount(ItemsList, {
    items: [waiting, item("quiet", { text: "nothing waits" })],
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  const rows = [...list.container.querySelectorAll("button")].filter((row) =>
    /Waiting on you/.test(row.textContent),
  );
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /renew the passport/);
  assert.equal(rows[0].querySelector("em").textContent, "Waiting on you: 2");
  await list.unmount();

  const page = await mount(
    ItemDetail,
    detailProps({ item: waiting, events: [] }),
  );
  assert.equal(
    page.container.textContent.match(/Waiting on you: 2/g)?.length,
    1,
  );
  assert.equal(page.container.querySelector('a[href="/pending"]'), null);
  await page.unmount();
});
