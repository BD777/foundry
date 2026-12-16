// The day boundary is the browser's: pin a zone eight hours from UTC.
process.env.TZ = "Asia/Shanghai";

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/items",
});
const { i18n } = await import("../src/i18n/index.ts");
const { liveStore } = await import("../src/live/index.ts");
await i18n.changeLanguage("en");
const { ItemsCard } =
  await import("../src/features/personal-agent/items-card.tsx");
const { ItemsList } =
  await import("../src/features/personal-agent/items-list.tsx");
const { ItemDetail: ItemSidebar } =
  await import("../src/features/personal-agent/items-detail.tsx");
const { ItemDetailPane } =
  await import("../src/features/personal-agent/items-detail-pane.tsx");
const { ItemConversation } =
  await import("../src/features/personal-agent/item-conversation.tsx");

function ItemDetail(props) {
  return createElement(
    ItemConversation,
    {
      devices: [],
      item: props.detail.item,
      onBack() {},
      workspaces: props.workspaces,
      renderPanel: (tab, onTab, onClose, insideDialog, file, onDismiss) =>
        createElement(ItemDetailPane, {
          ...props,
          tab,
          onTab,
          onClose,
          onDismiss,
          insideDialog,
          file,
        }),
    },
    (_, onOpenPanel) => createElement(ItemSidebar, { ...props, onOpenPanel }),
  );
}

const { WorkspaceItems } =
  await import("../src/features/personal-agent/workspace-items.tsx");
const { clearAssistantThreads } =
  await import("../src/features/personal-agent/assistant-threads.ts");
// Held item conversations follow the stream; nothing is left following it.
after(() => clearAssistantThreads());
const { AssistantItemsPage } =
  await import("../src/features/personal-agent/items-page.tsx");
const { ItemsReview } =
  await import("../src/features/personal-agent/items-review.tsx");

// The live reads subscribe to the stream; nothing streams here. A test
// whose view waits for the stream to open (an item's conversation) opens it.
let streamSource;
globalThis.EventSource = class {
  constructor() {
    streamSource = this;
  }
  addEventListener() {}
  close() {}
};
async function openStream() {
  await act(async () => {
    streamSource?.onopen?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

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
  // Each view starts without what the one before it read.
  liveStore.clear();
  clearAssistantThreads();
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
    activity: {
      tier: "running",
      reason: "helper_running",
      sessionId: "sess_ccm",
    },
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
  assert.match(text, /Helper working · ccm-omh-integration/);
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

test("each item row names its activity in both the lead and the visible words", async () => {
  const doing = (tier, reason) => ({
    owner: "assistant",
    activity: { tier, reason },
  });
  const cases = [
    ["buy paper", {}, "Your to-do", 'input[aria-description="Your to-do"]'],
    [
      "confirm date",
      doing("you", "request"),
      "Waiting for you",
      ".lucide-circle-help",
    ],
    [
      "check rollout",
      doing("running", "holder_running"),
      "Working",
      ".lucide-loader-circle",
    ],
    [
      "write notes",
      doing("running", "helper_running"),
      "Helper working",
      ".lucide-loader-circle",
    ],
    [
      "keep digest",
      doing("quiet", "not_started"),
      "Not started",
      ".lucide-circle-dashed",
    ],
    [
      "fix gateway",
      doing("attention", "holder_failed"),
      "Run failed",
      ".lucide-circle-alert",
    ],
    [
      "wait for vendor",
      doing("quiet", "waiting_external"),
      "Waiting on others",
      ".lucide-clock",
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
  assert.doesNotMatch(page.container.textContent, /nothing running/i);
  await page.unmount();
});

test("「Needs you」 is pinned above the days: the person's turn first, then what went wrong", async () => {
  const yesterday = new Date(Date.now() - 26 * 60 * 60_000).toISOString();
  const page = await mount(ItemsList, {
    items: [
      item("run", {
        text: "running today",
        owner: "assistant",
        activity: { tier: "running", reason: "holder_running" },
      }),
      item("cancelled", {
        text: "step was cancelled",
        owner: "assistant",
        updatedAt: yesterday,
        activity: { tier: "attention", reason: "dispatch_cancelled" },
      }),
      item("ask", {
        text: "pick a vendor",
        owner: "assistant",
        updatedAt: yesterday,
        activity: { tier: "you", reason: "request" },
      }),
      item("accept", {
        text: "accept the guide",
        owner: "assistant",
        activity: { tier: "quiet", reason: "in_review" },
        plan: {
          mode: "execute",
          progress: "review",
          deliverables: [
            {
              id: "d1",
              text: "guide",
              doneWhen: "reviewed",
              state: "delivered",
            },
          ],
        },
      }),
    ],
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  try {
    const sections = [...page.container.querySelectorAll("section")];
    assert.equal(sections[0].getAttribute("aria-label"), "Needs you");
    assert.equal(sections[0].dataset.pinned, "needs-you");
    const pinned = [...sections[0].querySelectorAll("button[title]")].map(
      (row) => row.getAttribute("title"),
    );
    assert.deepEqual(pinned, ["pick a vendor", "step was cancelled"]);
    assert.equal(sections[1].getAttribute("aria-label"), "Today");
    const today = [...sections[1].querySelectorAll("button[title]")].map(
      (row) => row.getAttribute("title"),
    );
    assert.deepEqual(today, ["running today", "accept the guide"]);
    assert.equal(
      sections.length,
      2,
      "yesterday's rows sit in the pinned group only",
    );
    // Awaiting acceptance is secondary text; it does not pin the row.
    const accept = page.container.querySelector(
      'button[title="accept the guide"]',
    );
    assert.match(accept.textContent, /In review · 1 to accept/);
  } finally {
    await page.unmount();
  }
});

test("an unread reply shows its dot whether or not work runs, as the Chat list does", async () => {
  const page = await mount(ItemsList, {
    items: [
      item("running", {
        text: "running with a reply",
        owner: "assistant",
        answerUnread: true,
        activity: { tier: "running", reason: "holder_running" },
      }),
      item("unread", {
        text: "just a reply",
        owner: "assistant",
        answerUnread: true,
        activity: { tier: "you", reason: "unread_answer" },
      }),
    ],
    workspaces,
    busyId: "",
    onOpen: () => {},
    onTick: () => {},
  });
  try {
    const running = page.container.querySelector(
      'button[title="running with a reply"]',
    );
    assert.ok(running.querySelector("[data-unread-reply]"));
    assert.match(running.textContent, /New reply\s*· Working/);
    assert.ok(running.previousElementSibling.querySelector("[data-running]"));
    const unread = page.container.querySelector('button[title="just a reply"]');
    assert.ok(unread.querySelector("[data-unread-reply]"));
    assert.equal(unread.querySelector("em").textContent, "New reply");
  } finally {
    await page.unmount();
  }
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
    activity: { tier: "you", reason: "request" },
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
    activity: { tier: "you", reason: "request", sessionId: "sess_ask" },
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
    assert.match(text, /Moved forward · 2.*Waiting for you/s);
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
  assert.equal(
    page.container.querySelector("article h3").textContent,
    "ship the items page",
  );
  assert.doesNotMatch(
    page.container.textContent,
    /please ship it|the foundry project/,
  );
  assert.equal(page.container.querySelector("article dl"), null);
  assert.match(
    page.container.querySelector('[aria-label="Now"]').textContent,
    /Next wait for review/,
  );

  const helperLink = page.container.querySelector('a[href*="sess_helper"]');
  assert.ok(helperLink, "the helper links to its chat");
  assert.equal(helperLink.getAttribute("target"), "_blank");
  const background = await openReadingPane(
    page.container,
    /^Background & request/,
  );
  assert.match(background.textContent, /Zhang.*OpenLark|OpenLark.*Zhang/);
  assert.match(background.textContent, /please ship it/);
  const plan = [...background.querySelectorAll("button")].find(
    (button) => button.textContent === "Execution plan",
  );
  assert.ok(plan);
  await act(async () => plan.click());
  assert.match(background.textContent, /the foundry project/);
  await closeReadingPane(background);
  assert.equal(window.document.activeElement.textContent.trim(), "Background");

  assert.doesNotMatch(page.container.textContent, /All 1/);
  await page.unmount();

  const added = [1, 2, 3].map((number) => ({
    ...detail.item.helpers[0],
    sessionId: `sess_extra_${number}`,
  }));
  const many = await mount(
    ItemDetail,
    detailProps({
      ...detail,
      item: { ...detail.item, helpers: [...detail.item.helpers, ...added] },
    }),
  );
  const links = 'a[href*="/chats/"]';
  assert.equal(
    many.container.querySelector("article").querySelectorAll(links).length,
    3,
  );
  const sessions = await openReadingPane(many.container, /^All 4/);
  assert.equal(sessions.querySelectorAll(links).length, 4);
  await closeReadingPane(sessions);
  await many.unmount();
});

test("the Needs-you bar opens one request or a list and keeps the reply draft across closing and remount", async () => {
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
  const noRequests = await mount(ItemPendingCards, {
    ...props,
    pending: {
      ...props.pending,
      list: { items: [props.pending.list.items[2]] },
    },
  });
  assert.equal(
    noRequests.container.querySelector('[aria-label="Needs you"]'),
    null,
  );
  await noRequests.unmount();

  let page = await mount(ItemPendingCards, {
    ...props,
    pending: { ...props.pending, list: { items: [wait] } },
  });
  assert.match(page.container.textContent, /Can we run/);
  let dialog = await openDetailDialog(page.container, "Review");
  assert.equal(dialog.querySelector("[data-clamped]").textContent, reason);
  await closeDetailDialog(dialog);
  await page.unmount();

  page = await mount(ItemDetail, {
    ...detailProps({
      item: item("waiting", {
        plan: {
          mode: "record",
          progress: "working",
          nextAction: "Run the comparison",
        },
      }),
      events: [],
    }),
    needsYou: createElement(ItemPendingCards, props),
  });
  const sidebar = page.container.querySelector("article");
  const bar = sidebar.querySelector('[aria-label="Needs you"]');
  assert.equal(sidebar.firstElementChild, bar);
  assert.match(bar.textContent, /2 requests need you/);
  assert.match(bar.textContent, /1 approval · 1 action · Oldest/);
  assert.equal(
    bar.querySelectorAll('button[aria-haspopup="dialog"]').length,
    1,
  );
  assert.equal(bar.querySelector("a"), null);
  assert.equal(
    sidebar.querySelector('[aria-label="Now"]').contains(bar),
    false,
  );
  const openRequest = async (title) => {
    const list = await openDetailDialog(page.container, "View");
    await selectRequest(list, title);
    return list;
  };
  dialog = await openRequest("Can we run");
  assert.ok(dialog.querySelector('article button[aria-haspopup="menu"]'));
  // A selected card's sticky footer sits on the body's bottom edge: no bottom
  // padding there (the card's wrapper keeps the end space), the list keeps it.
  const body = dialog.querySelector(".fdy-dialog-body");
  assert.ok(body.classList.contains("pb-0"));
  assert.ok(body.firstElementChild.classList.contains("pb-6"));
  assert.equal(dialog.querySelector("[data-clamped]").textContent, reason);
  const link = dialog.querySelector('a[href="/pending?item=pending_wait"]');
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
  dialog = await openRequest("Allow the comparison");
  assert.match(
    dialog.querySelector("article").textContent,
    /Allow the comparison/,
  );
  assert.equal(
    dialog.querySelector('a[href="/chats/sess_comparison?workspace=ws_source"]')
      .textContent,
    "Conversation Review the comparison",
  );
  assert.equal(dialog.querySelector('a[href^="/items/"]'), null);
  await act(async () =>
    dialog.querySelector('[aria-label="Back to requests"]').click(),
  );
  await selectRequest(dialog, "Can we run");
  assert.equal(
    dialog.querySelector("textarea").value,
    "Use the isolated workspace.",
  );
  await page.unmount();

  page = await mount(ItemPendingCards, props);
  dialog = await openRequest("Can we run");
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
  const dialog = await openReadingPane(page.container, /^Activity history/);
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

async function selectRequest(dialog, title) {
  const request = [...dialog.querySelectorAll("button")].find((node) =>
    node.textContent.startsWith(title),
  );
  assert.ok(request, title);
  await act(async () => request.click());
}

async function closeDetailDialog(dialog) {
  const close = dialog.querySelector('button[aria-label^="Close "]');
  assert.ok(close);
  await act(async () => close.click());
}

async function openReadingPane(container, label) {
  const button = [...container.querySelectorAll("article button")].find(
    (node) =>
      label.test(node.getAttribute("aria-label") ?? node.textContent.trim()),
  );
  assert.ok(button, String(label));
  await act(async () => button.click());
  const back = container.querySelector(
    'button[aria-label="Back to item details"]',
  );
  assert.ok(back, "reading pane has a back button");
  assert.equal(window.document.activeElement === back, true);
  assert.equal(back.closest('[role="dialog"]'), null);
  return back.closest("section");
}

async function closeReadingPane(pane) {
  await act(async () =>
    pane.querySelector('button[aria-label="Close reading pane"]').click(),
  );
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
  // The rows say what the item read of its sessions: nothing is read per row.
  answer = () => undefined;
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const detail = {
    item: item("lives", {
      text: "item ledger",
      homeWorkspaceId: "ws_home",
      touches: ["ws_docs", "ws_gone"],
      holderSessionId: "sess_holder",
      holder: {
        sessionId: "sess_holder",
        status: "running",
        model: "opus",
        effort: "high",
      },
      activity: {
        tier: "running",
        reason: "holder_running",
        since: nowIso,
        sessionId: "sess_holder",
      },
      updatedAt: at(65),
      helpers: [
        {
          sessionId: "sess_recent",
          workspaceId: "ws_home",
          status: "done",
          title: "Another conversation",
          startedAt: nowIso,
        },
      ],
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

  calls.length = 0;
  const page = await mount(ItemDetail, detailProps(detail));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.ok(
    !calls.some(({ path }) => path.startsWith("/api/agent-sessions/")),
    "no session is read per row",
  );
  const text = page.container.textContent;
  const home = page.container.querySelector(
    'a[href="/workspace?workspace=ws_home"]',
  );
  assert.ok(home, "the home links to its workspace");
  assert.equal(home.textContent, "Foundry");
  const plan = await openReadingPane(page.container, /^Execution plan/);
  assert.ok(plan.querySelector('a[href="/workspace?workspace=ws_docs"]'));
  assert.match(plan.textContent, /A workspace you can't see/);
  await closeReadingPane(plan);
  assert.doesNotMatch(text, /ws_gone|sess_holder|sess_old/);
  const holder = page.container.querySelector('a[href="/chats/sess_holder"]');
  assert.ok(holder, "the chat that follows the item links to it");
  assert.match(
    holder.textContent,
    /Following sessionIn progress · opus high · \d{1,2}:\d{2}/i,
  );
  assert.match(holder.title, /^Following session · In progress · opus high/i);
  assert.ok(holder.querySelector("[data-running]"), "a running holder spins");
  assert.equal(holder.querySelector("time").dateTime, nowIso);
  const sidebar = page.container.querySelector("article");
  assert.equal(sidebar.querySelectorAll(":scope > header").length, 1);
  assert.equal(sidebar.querySelector("header h3").textContent, "item ledger");
  assert.doesNotMatch(
    sidebar.querySelector("header").textContent,
    /Following|Created/,
  );
  const time = sidebar.querySelector("header time");
  assert.match(time.textContent, /1h$/);
  assert.match(time.title, /Created.+\nUpdated/);
  assert.equal(sidebar.querySelector('a[href^="/chats/"]'), holder);
  assert.match(
    sidebar.querySelector('a[href*="sess_recent"]').textContent,
    /Done/,
  );
  assert.equal(
    sidebar.querySelectorAll('[aria-label="Materials"] button').length,
    3,
  );
  const history = await openReadingPane(page.container, /^Activity history/);
  assert.match(history.textContent, /Workspace: Assistant's inbox → Foundry/);
  assert.match(history.textContent, /A chat started following it/);
  assert.match(history.textContent, /Another chat took it over/);
  assert.match(history.textContent, /The chat stopped following it/);
  await closeReadingPane(history);
  const menu = await openMenu(page.container, "item ledger");
  await selectMenuItem(
    menu,
    "Change workspace",
    page.container,
    '[aria-label^="Choose the workspace"]',
  );
  await page.unmount();
});

test("an inbox item linked to a workspace chat names that workspace in its sidebar", async () => {
  const page = await mount(
    ItemDetail,
    detailProps({
      item: item("tracked", { touches: ["ws_docs"] }),
      events: [],
    }),
  );
  try {
    const workspace = page.container.querySelector(
      'article a[href="/workspace?workspace=ws_docs"]',
    );
    assert.equal(workspace?.textContent, "Docs");
  } finally {
    await page.unmount();
  }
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

test("the person's item shows its words and the deliverables empty state", async () => {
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
  assert.match(text, /Your to-do/);
  assert.match(
    page.container.querySelector("article header time").title,
    /今天下班前/,
  );
  assert.match(text, /No deliverables agreed yet/);
  assert.doesNotMatch(text, /去公司收拾工位上的东西/);
  const dialog = await openReadingPane(page.container, /^Background & request/);
  assert.equal(
    dialog.querySelector("blockquote")?.textContent,
    "去公司收拾工位上的东西",
  );
  assert.match(dialog.textContent, /Web/);
  await page.unmount();
});

test("an unstarted assistant item keeps the continue action in its menu and links to history", async () => {
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const page = await mount(
    ItemDetail,
    detailProps({
      item: item("waiting", {
        owner: "assistant",
        text: "check the batch",
        activity: { tier: "quiet", reason: "not_started" },
      }),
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
  const article = page.container.querySelector("article");
  assert.match(article.querySelector("header").textContent, /Not started/);
  assert.equal(article.querySelector('[aria-label="Now"]'), null);
  assert.equal(
    article.querySelector('[aria-label="Activity history (2 entries)"]')
      .textContent,
    "History2",
  );
  const menu = await openMenu(page.container, "check the batch");
  assert.ok(
    menu.some(
      (option) => option.textContent === "Ask the assistant to continue",
    ),
  );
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
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    // The conversation is read by the item (its thread), not by a list.
    if (url.pathname.endsWith("/items/conversation/thread"))
      return { sessions: [], earlier: [] };
    if (url.pathname.startsWith(`/api/assistants/${assistantId}/`)) return [];
    return undefined;
  };
  const page = await mount(AssistantItemsPage, {
    selectedItemId: selected.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  await openStream();
  assert.ok(
    !calls.some(({ path }) => path === "/api/agent-sessions"),
    "no session list is read for an item",
  );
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
  await openStream();
  assert.ok(
    calls.some(({ path }) => path.endsWith("/items/conversation/thread")),
    "an archived item's conversation is read by the item (archived sessions included)",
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

test("a document opened from a tab goes back to that tab; closing the details leaves no tab behind", async () => {
  const assistantId = "asst_docs";
  const now = new Date().toISOString();
  const selected = item("docs", {
    owner: "assistant",
    text: "梳理 Hive 方案",
    plan: {
      mode: "execute",
      progress: "review",
      deliverables: [
        {
          id: "d1",
          text: "梳理报告",
          doneWhen: "- 写完",
          state: "delivered",
          deliveredAt: now,
          conclusion: "结论见报告。",
          refs: [
            {
              kind: "file",
              ref: "recon/SUMMARY.md",
              label: "最终梳理报告",
              workspaceId: "ws_home",
            },
          ],
        },
      ],
    },
  });
  window.localStorage.removeItem("foundry:items:details-column-open");
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [selected], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/docs"))
      return { assistantId, item: selected, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    if (url.pathname === "/api/workspace-files/read")
      return {
        workspaceId: "ws_home",
        path: "recon/SUMMARY.md",
        content: "# 报告\n\n正文",
        truncated: false,
      };
    return [];
  };
  window.happyDOM.setViewport({ width: 1500 });
  const page = await mount(AssistantItemsPage, {
    selectedItemId: "docs",
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  const settle = () =>
    act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  await settle();
  // The reading pane is the section that holds the Back button.
  const pane = () =>
    page.container
      .querySelector('button[aria-label="Back to item details"]')
      ?.closest("section");
  const paneButton = (label) =>
    [...(pane()?.querySelectorAll("button") ?? [])].find(
      (button) => button.getAttribute("aria-label") === label,
    );
  const details = () =>
    [...page.container.querySelectorAll("header button")].find(
      (button) => button.textContent === "Details",
    );
  // The sidebar mounts again when the details column is shown again.
  const sidebarRow = () =>
    [...page.container.querySelectorAll("aside button")].find((button) =>
      /梳理报告/.test(button.textContent),
    );
  const openDocFromTab = async () => {
    const row = sidebarRow();
    assert.ok(row, "the sidebar lists the deliverable");
    await act(async () => row.click());
    assert.equal(pane()?.getAttribute("aria-label"), "Deliverables");
    const doc = paneButton("Open 最终梳理报告");
    assert.ok(doc, "the deliverables tab links the document");
    await act(async () => doc.click());
    await settle();
    assert.equal(pane()?.getAttribute("aria-label"), "最终梳理报告");
  };
  try {
    // Back returns to the tab the document came from.
    await openDocFromTab();
    await act(async () => paneButton("Back to item details").click());
    assert.equal(pane()?.getAttribute("aria-label"), "Deliverables");
    await act(async () => paneButton("Close reading pane").click());
    assert.equal(pane(), undefined);

    // Closing the pane from the document leaves no tab behind.
    await openDocFromTab();
    await act(async () => paneButton("Close reading pane").click());
    assert.equal(pane(), undefined, "the close button returns to the sidebar");
    await act(async () => details().click());
    await act(async () => details().click());
    assert.equal(pane(), undefined, "and the details reopen on the sidebar");

    // Hiding and showing the details from a document opens the sidebar.
    await openDocFromTab();
    await act(async () => details().click());
    await act(async () => details().click());
    assert.equal(pane(), undefined, "the details reopen on the sidebar");

    // A second document opened while one shows replaces it, and Back still
    // returns to the tab the first one came from.
    await openDocFromTab();
    const another = [...page.container.querySelectorAll("aside button")].find(
      (button) => button.getAttribute("aria-label") === "Open 最终梳理报告",
    );
    assert.ok(another, "the sidebar keeps its document chip");
    await act(async () => another.click());
    await settle();
    assert.equal(pane()?.getAttribute("aria-label"), "最终梳理报告");
    await act(async () => paneButton("Back to item details").click());
    assert.equal(
      pane()?.getAttribute("aria-label"),
      "Deliverables",
      "Back returns to the first document's tab",
    );
    await act(async () => paneButton("Close reading pane").click());
  } finally {
    await page.unmount();
    window.localStorage.removeItem("foundry:items:details-column-open");
  }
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
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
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
    const drawer = window.document.querySelector('[role="dialog"]');
    const background = [...drawer.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Background & request",
    );
    assert.ok(background);
    await act(async () => background.click());
    assert.equal(
      window.document.activeElement.getAttribute("aria-label"),
      "Back to item details",
    );
    const planTab = [
      ...drawer
        .querySelector('section[aria-label="Background & request"]')
        .querySelectorAll("button"),
    ].find((button) => button.textContent.trim() === "Execution plan");
    assert.ok(planTab);
    await act(async () => {
      planTab.focus();
      planTab.click();
    });
    assert.equal(window.document.activeElement === planTab, true);
    await act(async () =>
      drawer.querySelector('button[aria-label="Close Execution plan"]').click(),
    );
    assert.equal(window.document.activeElement === background, true);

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
  assert.match(chat.querySelector("article").textContent, /item unassigned/);
  const background = await openReadingPane(chat, /^Background & request/);
  assert.match(background.textContent, /Confirm the room booking/);
  await closeReadingPane(background);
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

test("an item shows what waits on the person: its turn on its row, the entries in its detail", async () => {
  const waiting = item("waiting", {
    owner: "assistant",
    text: "renew the passport",
    activity: { tier: "you", reason: "request", since: nowIso },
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
    /Waiting for you/.test(row.textContent),
  );
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /renew the passport/);
  assert.equal(rows[0].querySelector("em").textContent, "Waiting for you");
  await list.unmount();

  const page = await mount(
    ItemDetail,
    detailProps({ item: waiting, events: [] }),
  );
  assert.equal(
    page.container.querySelector("article header [data-activity]").textContent,
    "Waiting for you",
  );
  assert.equal(page.container.querySelector('a[href="/pending"]'), null);
  await page.unmount();
});

test("deliverables follow the item header and their empty state can ask the assistant", async () => {
  const detail = {
    item: item("needs-deliverables", {
      owner: "assistant",
      text: "review the rollout",
    }),
    events: [],
  };
  let opened = false;
  answer = (method, url) =>
    method === "POST" && url.pathname === "/api/assistants/asst_1/inbox"
      ? {}
      : undefined;
  const page = await mount(ItemDetail, {
    ...detailProps(detail),
    needsYou: createElement("p", {}, "Confirm rollout window"),
    onOpenAssistant: () => {
      opened = true;
    },
  });
  try {
    const article = page.container.querySelector("article");
    assert.equal(
      article.firstElementChild.textContent,
      "Confirm rollout window",
    );
    assert.equal(
      article
        .querySelector("header")
        .nextElementSibling.getAttribute("aria-label"),
      "Deliverables",
    );
    calls.length = 0;
    const request = [...article.querySelectorAll("button")].find(
      (button) => button.textContent === "Ask assistant",
    );
    assert.ok(request);
    await act(async () => request.click());
    const message = calls.find(({ method }) => method === "POST");
    assert.equal(message.path, "/api/assistants/asst_1/inbox");
    assert.match(
      message.body.text,
      /needs-deliverables.*checkable done-when standard.*align with me/,
    );
    assert.ok(opened);
  } finally {
    await page.unmount();
  }
});

function delivery(id, fields = {}) {
  return {
    id,
    text: `Deliverable ${id}`,
    doneWhen: "All three regions have dashboard links",
    state: "planned",
    confirmedAt: nowIso,
    ...fields,
  };
}

function verification(verdict) {
  return {
    verdict,
    method: "Compared the dashboards with the rollout log",
    conclusion: "Two of three regions match",
    refs: [
      {
        kind: "url",
        ref: "https://example.org/verification",
        label: "Verification report",
      },
    ],
    verifierSessionId: "sess_verifier",
    at: nowIso,
  };
}

function deliveryItem(deliverables) {
  return item("delivery", {
    revision: 8,
    plan: { mode: "record", progress: "working", deliverables },
  });
}

function namedButton(root, name) {
  const button = [...root.querySelectorAll("button")].find(
    (element) =>
      (element.getAttribute("aria-label") ?? element.textContent.trim()) ===
      name,
  );
  assert.ok(button, name);
  return button;
}

function press(element, key, modifiers = {}) {
  return act(async () =>
    element.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...modifiers,
      }),
    ),
  );
}

function typeTextarea(input, value) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("the rail shows one priority per deliverable and the pane retains evidence and stale verification", async () => {
  const failed = verification("failed");
  const selected = deliveryItem([
    delivery("accept", {
      state: "delivered",
      confirmedAt: undefined,
      verification: failed,
      verificationStale: true,
    }),
    delivery("unconfirmed", {
      confirmedAt: undefined,
      doneWhen: "- Dashboards for all three regions\n- Rollout log linked",
    }),
    delivery("failed", {
      state: "delivered",
      acceptedAt: nowIso,
      verification: failed,
    }),
    delivery("stale", {
      verification: verification("passed"),
      verificationStale: true,
      conclusion: "The May rollout is documented.",
      refs: [
        { kind: "url", ref: "https://example.org/report", label: "Report" },
      ],
    }),
    delivery("legacy", { text: "Import costs", doneWhen: "Import costs" }),
    delivery("progress", { state: "in_progress", note: "Waiting for June" }),
  ]);
  const page = await mount(
    ItemDetail,
    detailProps({ item: selected, events: [] }),
  );
  try {
    const rail = page.container.querySelector(
      'section[aria-label="Deliverables"]',
    );
    assert.deepEqual(
      [...rail.querySelectorAll("button strong + span")].map(
        (element) => element.textContent,
      ),
      [
        "Waiting for your acceptance",
        "Planned",
        "Verification failed",
        "Verification out of date",
        "Completion standard needed",
        "In progress · Waiting for June",
      ],
    );
    const pane = await openReadingPane(page.container, /^Edit$/);
    assert.doesNotMatch(pane.textContent, /Confirm|Draft|After confirmation/);
    const cardOf = (text) =>
      [...pane.querySelectorAll("article")].find(
        (element) => element.querySelector("h3")?.textContent === text,
      );
    assert.deepEqual(
      [...cardOf("Deliverable unconfirmed").querySelectorAll("dd li")].map(
        (entry) => entry.textContent,
      ),
      ["Dashboards for all three regions", "Rollout log linked"],
    );
    assert.equal(cardOf("Deliverable stale").querySelector("dd ul"), null);
    const card = cardOf("Deliverable stale");
    assert.match(card.textContent, /Verification out of date/);
    assert.match(
      card.textContent,
      /Compared the dashboards with the rollout log/,
    );
    assert.match(card.textContent, /Two of three regions match/);
    assert.match(card.textContent, /The May rollout is documented/);
    assert.deepEqual(
      [...card.querySelectorAll("a")].map((link) => link.getAttribute("href")),
      [
        "https://example.org/report",
        "https://example.org/verification",
        "/chats/sess_verifier",
      ],
    );
    assert.equal(card.querySelector("time").dateTime, nowIso);
    await closeReadingPane(pane);
    assert.equal(window.document.activeElement, namedButton(rail, "Edit"));
  } finally {
    await page.unmount();
  }
});

test("the inline editor validates the standard, saves one card by keyboard, and restores focus", async () => {
  const first = delivery("d7", {
    state: "in_progress",
    note: "Current progress",
  });
  const second = delivery("d8");
  delete second.confirmedAt;
  const selected = deliveryItem([first, second]);
  answer = (method, url) =>
    method === "PUT" && url.pathname.endsWith("/items/delivery")
      ? selected
      : undefined;
  const page = await mount(
    ItemDetail,
    detailProps({ item: selected, events: [] }),
  );
  try {
    const pane = await openReadingPane(page.container, /^Edit$/);
    const pencil = namedButton(pane, "Edit deliverable: Deliverable d7");
    await act(async () => pencil.click());
    assert.equal(pane.querySelectorAll("form").length, 1);
    assert.ok(namedButton(pane, "Edit deliverable: Deliverable d8").disabled);
    let [content, standard] = pane.querySelectorAll("form textarea");
    assert.ok(
      window.document.activeElement === content,
      "focus starts in deliverable content",
    );
    assert.ok(standard.required);
    assert.match(content.className, /field-sizing-content/);
    calls.length = 0;
    await typeTextarea(standard, " ");
    await press(standard, "Enter", { ctrlKey: true });
    assert.equal(calls.filter(({ method }) => method === "PUT").length, 0);
    assert.match(
      pane.querySelector("form").textContent,
      /Enter the deliverable and its done-when standard/,
    );
    await press(standard, "Escape");
    assert.equal(pane.querySelector("form"), null);
    assert.ok(
      window.document.activeElement === pencil,
      "focus returns to the pencil",
    );
    await act(async () => pencil.click());
    [, standard] = pane.querySelectorAll("form textarea");
    await typeTextarea(standard, "Check dashboards\nand rollout logs");
    await press(standard, "Enter", { metaKey: true });
    assert.deepEqual(calls.find(({ method }) => method === "PUT")?.body, {
      revision: 8,
      plan: {
        deliverables: [
          { ...first, doneWhen: "Check dashboards\nand rollout logs" },
          second,
        ],
      },
    });
    assert.ok(
      window.document.activeElement === pencil,
      "focus returns to the pencil",
    );
    await act(async () => namedButton(pane, "Add deliverable").click());
    assert.equal(pane.querySelector("form textarea").value, "");
    await press(pane.querySelector("form textarea"), "Escape");
    assert.ok(
      window.document.activeElement === namedButton(pane, "Add deliverable"),
      "focus returns to Add",
    );
  } finally {
    await page.unmount();
  }
});

test("review actions use the item revision and any deliverable can be dropped or deleted", async () => {
  const legacy = delivery("Legacy", { confirmedAt: undefined });
  const result = delivery("Result", {
    state: "delivered",
    verification: verification("uncertain"),
  });
  const selected = deliveryItem([legacy, result]);
  answer = (method, url) =>
    method === "POST" && url.pathname.includes("/items/delivery/deliverables/")
      ? selected
      : undefined;
  const page = await mount(
    ItemDetail,
    detailProps({ item: selected, events: [] }),
  );
  try {
    const pane = await openReadingPane(page.container, /^Edit$/);
    calls.length = 0;
    for (const label of ["Accept", "Send back"]) {
      await act(async () => namedButton(pane, label).click());
    }
    const form = pane.querySelector("form");
    assert.match(form.textContent, /with your other changes/);
    await typeTextarea(
      form.querySelector("textarea"),
      "  Please include June costs.  ",
    );
    await press(form.querySelector("textarea"), "Enter", { ctrlKey: true });
    assert.deepEqual(
      calls
        .filter(({ method }) => method === "POST")
        .map(({ path, body }) => [
          path.replace(
            "/api/assistants/asst_1/items/delivery/deliverables/",
            "",
          ),
          body,
        ]),
      [
        ["accept", { revision: 8, deliverableId: "Result" }],
        [
          "reject",
          {
            revision: 8,
            deliverableId: "Result",
            text: "Please include June costs.",
          },
        ],
      ],
    );
    for (const name of ["Deliverable Result", "Deliverable Legacy"]) {
      const menu = await openMenu(pane, name);
      assert.ok(menu.some((entry) => entry.textContent === "Drop"));
      assert.ok(menu.some((entry) => entry.textContent === "Delete"));
      await press(menu[0], "Escape");
    }
  } finally {
    await page.unmount();
  }
});

test("a delivery Foundry could not check names the file and computer, and only the person accepts it without the check", async () => {
  const offlineRef = {
    kind: "file",
    ref: "out/report.md",
    workspaceId: "ws_away",
  };
  const record = {
    at: nowIso,
    sessionId: "sess_writer",
    refs: [offlineRef],
    problems: [
      {
        ref: offlineRef,
        reason: "device_offline",
        deviceId: "dev_away",
        deviceLabel: "Studio Mac",
      },
    ],
  };
  const pending = delivery("Report", {
    state: "in_progress",
    note: "Writing",
    uncheckedDelivery: record,
  });
  const accepted = delivery("Summary", {
    state: "delivered",
    acceptedAt: nowIso,
    refs: [offlineRef],
    uncheckedDelivery: {
      ...record,
      acceptedAt: nowIso,
      note: "unchecked: device offline",
    },
  });
  const selected = deliveryItem([pending, accepted]);
  answer = (method, url) =>
    method === "POST" && url.pathname.includes("/items/delivery/deliverables/")
      ? selected
      : undefined;
  const page = await mount(
    ItemDetail,
    detailProps({ item: selected, events: [] }),
  );
  try {
    const rail = page.container.querySelector(
      'section[aria-label="Deliverables"]',
    );
    assert.deepEqual(
      [...rail.querySelectorAll("button strong + span")].map(
        (element) => element.textContent,
      ),
      ["Delivery not verified", "Accepted by you"],
    );
    const pane = await openReadingPane(page.container, /^Edit$/);
    const cardOf = (text) =>
      [...pane.querySelectorAll("article")].find(
        (element) => element.querySelector("h3")?.textContent === text,
      );
    const card = cardOf("Deliverable Report");
    const notice = card.querySelector('[role="status"]');
    assert.ok(notice, "the card shows the unchecked delivery");
    assert.match(notice.textContent, /^Delivery not verified/);
    assert.match(
      notice.textContent,
      /out\/report\.md on Studio Mac \(offline\)/,
    );
    assert.match(
      notice.textContent,
      /found missing can’t be accepted this way/,
    );
    assert.equal(
      [...card.querySelectorAll("button")].some(
        (button) => button.textContent.trim() === "Send back",
      ),
      false,
      "nothing delivered to send back",
    );
    calls.length = 0;
    await act(async () =>
      namedButton(card, "Accept without the check").click(),
    );
    assert.deepEqual(
      calls
        .filter(({ method }) => method === "POST")
        .map(({ path, body }) => [path, body]),
      [
        [
          "/api/assistants/asst_1/items/delivery/deliverables/accept",
          { revision: 8, deliverableId: "Report", unchecked: true },
        ],
      ],
    );
    const done = cardOf("Deliverable Summary");
    assert.equal(done.querySelector('[role="status"]'), null);
    assert.match(done.textContent, /Accepted without the check/);
    assert.equal(
      [...done.querySelectorAll("button")].some((button) =>
        /Accept/.test(button.textContent),
      ),
      false,
    );
  } finally {
    await page.unmount();
  }
});

test("deliverable changes show at once and reach the assistant as one message", async () => {
  const plan = delivery("d1", { text: "Price table" });
  const shipped = delivery("d2", { text: "Release notes", state: "planned" });
  const result = delivery("d3", {
    text: "Dashboard",
    state: "delivered",
    conclusion: "Linked in the rollout log.",
  });
  let current = deliveryItem([plan, shipped, result]);
  let releasePut;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if ((init.method ?? "GET").toUpperCase() === "PUT" && releasePut === null)
      await new Promise((resolve) => (releasePut = resolve));
    return realFetch(input, init);
  };
  answer = (method, url) => {
    const body = calls.at(-1)?.body;
    if (method === "PUT" && url.pathname.endsWith("/items/delivery")) {
      current = {
        ...current,
        revision: current.revision + 1,
        plan: { ...current.plan, deliverables: body.plan.deliverables },
      };
      return current;
    }
    if (method === "POST" && url.pathname.endsWith("/deliverables/reject")) {
      current = {
        ...current,
        revision: current.revision + 1,
        plan: {
          ...current.plan,
          deliverables: current.plan.deliverables.map((value) =>
            value.id === "d3"
              ? { ...value, state: "in_progress", rejection: body.text }
              : value,
          ),
        },
      };
      return current;
    }
    if (method === "POST" && url.pathname === "/api/assistants/asst_1/inbox")
      return { id: "inbox_1", text: body.text, status: "pending" };
    return undefined;
  };
  const page = await mount(
    ItemDetail,
    detailProps({ item: current, events: [] }),
  );
  try {
    const pane = await openReadingPane(page.container, /^Edit$/);
    calls.length = 0;
    releasePut = null;
    await act(async () =>
      namedButton(pane, "Edit deliverable: Price table").click(),
    );
    const [, standard] = pane.querySelectorAll("form textarea");
    await typeTextarea(standard, "- Prices for all plans\n- Currency shown");
    await press(standard, "Enter", { metaKey: true });
    assert.equal(pane.querySelector("form"), null, "the editor closes at once");
    const shown = [...pane.querySelectorAll("article")].find(
      (element) => element.querySelector("h3")?.textContent === "Price table",
    );
    assert.deepEqual(
      [...shown.querySelectorAll("dd li")].map((entry) => entry.textContent),
      ["Prices for all plans", "Currency shown"],
    );
    assert.ok(
      pane.querySelector('section[aria-busy="true"]'),
      "the save is in flight",
    );
    await act(async () => releasePut());
    releasePut = undefined;
    assert.match(pane.textContent, /1 change saved/);

    const releaseMenu = await openMenu(pane, "Release notes");
    await act(async () =>
      releaseMenu.find((entry) => entry.textContent === "Drop").click(),
    );
    await act(async () => namedButton(pane, "Send back").click());
    const form = pane.querySelector("form");
    await typeTextarea(form.querySelector("textarea"), "Add the June link.");
    await press(form.querySelector("textarea"), "Enter", { ctrlKey: true });
    assert.match(pane.textContent, /3 changes saved/);
    assert.equal(
      calls.filter(({ path }) => path.endsWith("/inbox")).length,
      0,
      "nothing goes to the assistant per card",
    );

    await act(async () => namedButton(pane, "Send now").click());
    const sent = calls.filter(({ path }) => path.endsWith("/inbox"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.itemId, "delivery");
    assert.equal(
      sent[0].body.text,
      [
        "I changed this item’s deliverables (saved, in effect now):",
        "- Changed “Price table”:",
        "  - Done when is now:",
        "    - Prices for all plans",
        "    - Currency shown",
        "- Dropped “Release notes”",
        "- Sent back “Dashboard”: Add the June link.",
      ].join("\n"),
    );
    assert.match(pane.textContent, /Sent 3 changes to the assistant/);
    assert.equal(
      calls.filter(({ path }) => path.includes("/deliverables/confirm")).length,
      0,
    );

    const outcome = namedButton(pane, "Edit outcome");
    await act(async () => outcome.click());
    const field = pane.querySelector("form textarea");
    await typeTextarea(field, "Pricing page is live");
    await press(field, "Enter", { ctrlKey: true });
    const strip = [...pane.querySelectorAll("[aria-live=polite]")].find(
      (element) => /1 change saved/.test(element.textContent),
    );
    assert.ok(strip, "the state is a strip of the pane");
    const scroller = pane.querySelector(".overflow-y-auto");
    assert.ok(
      scroller &&
        !scroller.contains(strip) &&
        strip.nextElementSibling === scroller,
      "the strip sits above the pane's scrolling content, not over it",
    );
    calls.length = 0;
    const background = [
      ...pane.querySelectorAll("button, [role=tab], [role=radio]"),
    ].find((element) => element.textContent.trim() === "Background & request");
    await act(async () => background.click());
    const flushed = calls.filter(({ path }) => path.endsWith("/inbox"));
    assert.equal(flushed.length, 1, "leaving the tab sends what is left");
    assert.match(flushed[0].body.text, /Outcome is now: Pricing page is live/);
  } finally {
    await page.unmount();
    globalThis.fetch = realFetch;
  }
});

test("completing an item lists unfinished deliverables, requires a reason, and shows a refusal inline", async () => {
  const selected = deliveryItem([
    delivery("planned", { text: "Verify June costs" }),
    delivery("progress", { text: "Review July costs", state: "in_progress" }),
    delivery("delivered", { text: "Send the May report", state: "delivered" }),
    delivery("dropped", { text: "Archive a draft report", state: "dropped" }),
  ]);
  let allow = false;
  answer = (method, url) =>
    allow && method === "PUT" && url.pathname.endsWith("/items/delivery")
      ? { ...selected, status: "done" }
      : undefined;
  const page = await mount(
    ItemDetail,
    detailProps({ item: selected, events: [] }),
  );
  try {
    calls.length = 0;
    const menu = await openMenu(page.container, selected.text);
    const dialog = await selectMenuItem(
      menu,
      "Done",
      window.document,
      '[role="dialog"]',
    );
    assert.match(dialog.textContent, /Verify June costs/);
    assert.match(dialog.textContent, /Review July costs/);
    assert.doesNotMatch(
      dialog.textContent,
      /Send the May report|Archive a draft report/,
    );
    const reason = dialog.querySelector("textarea");
    const submit = namedButton(dialog, "Mark done");
    assert.ok(reason.required);
    await typeTextarea(reason, " ");
    assert.ok(submit.disabled);
    assert.equal(calls.filter(({ method }) => method === "PUT").length, 0);
    await typeTextarea(
      reason,
      "  The remaining reports moved to another item.  ",
    );
    await act(async () => submit.click());
    assert.match(dialog.textContent, /Couldn't mark it done.*not found/s);
    assert.equal(
      reason.value.trim(),
      "The remaining reports moved to another item.",
    );
    allow = true;
    await act(async () => submit.click());
    assert.deepEqual(
      calls.filter(({ method }) => method === "PUT").at(-1)?.body,
      {
        revision: 8,
        status: "done",
        reason: "The remaining reports moved to another item.",
      },
    );
    assert.equal(window.document.querySelector('[role="dialog"]'), null);
  } finally {
    await page.unmount();
  }
});

test("the assistant home checkbox uses the same completion prompt", async () => {
  const selected = deliveryItem([delivery("pending")]);
  const completed = [];
  const page = await mount(
    ItemsCard,
    cardProps({
      open: { items: [selected], total: 1, offset: 0 },
      onTick: async (...args) => {
        completed.push(args);
      },
    }),
  );
  try {
    const checkbox = page.container.querySelector('input[type="checkbox"]');
    await act(async () => checkbox.click());
    const dialog = window.document.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /Deliverable pending/);
    assert.equal(completed.length, 0);
    await typeTextarea(
      dialog.querySelector("textarea"),
      "Moved to a follow-up item.",
    );
    await act(async () => namedButton(dialog, "Mark done").click());
    assert.deepEqual(completed, [
      [selected, true, "Moved to a follow-up item."],
    ]);
  } finally {
    await page.unmount();
  }
});

// DEV-422 (2026-12-15 screenshot): the list said "nothing running", the
// Sessions panel a stale Idle, and only the conversation's footer was right.
// All three now read the same item: its activity, holder and helpers.
test("list, header and Sessions panel agree while the holder runs after a helper asked", async () => {
  const assistantId = "asst_consistent";
  const started = new Date(Date.now() - 60_000).toISOString();
  const running = item("consistent", {
    owner: "assistant",
    text: "Revise the Redis to Hive guide",
    assistantId,
    holderSessionId: "sess_holder",
    holder: { sessionId: "sess_holder", status: "running", model: "opus" },
    activity: {
      tier: "running",
      reason: "holder_running",
      since: started,
      sessionId: "sess_holder",
    },
    plan: { mode: "execute", progress: "working" },
    helpers: [
      {
        sessionId: "sess_helper",
        title: "draft the guide",
        status: "asking",
        readOnly: false,
        startedAt: started,
      },
    ],
  });
  const holderSession = {
    id: "sess_holder",
    workspaceId: "ws_items",
    role: "personal_agent",
    status: "running",
    startedAt: started,
    lastActivityAt: started,
    input: { id: "input_holder", prompt: "Answer the helper", at: started },
    events: [],
  };
  window.localStorage.removeItem("foundry:items:details-column-open");
  calls.length = 0;
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [running], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/consistent/thread"))
      return { sessions: [holderSession], earlier: [] };
    if (url.pathname.endsWith("/items/consistent"))
      return { assistantId, item: running, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    if (url.pathname.endsWith("/agent-sessions/sess_holder"))
      return holderSession;
    return [];
  };
  window.happyDOM.setViewport({ width: 1500 });
  const page = await mount(AssistantItemsPage, {
    selectedItemId: running.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  try {
    await openStream();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    // The list: running, with a spinner; nothing pinned, no "nothing running".
    const row = page.container.querySelector(`button[title="${running.text}"]`);
    assert.equal(row.querySelector("em").textContent, "Working");
    assert.ok(row.previousElementSibling.querySelector("[data-running]"));
    assert.equal(
      page.container.querySelector('[data-pinned="needs-you"]'),
      null,
    );
    assert.doesNotMatch(page.container.textContent, /nothing running/i);
    // The details: the same word in the header, the holder running.
    const article = page.container.querySelector("article");
    assert.equal(
      article.querySelector("header [data-activity]").textContent,
      "Working",
    );
    const holder = article.querySelector('a[href="/chats/sess_holder"]');
    assert.match(holder.textContent, /Following session/);
    assert.match(holder.textContent, /In progress/);
    assert.ok(holder.querySelector("[data-running]"));
    assert.doesNotMatch(holder.textContent, /Idle/);
    // The conversation footer ("Working on it…") draws in the virtualized
    // transcript, which happy-dom does not lay out: the hermetic browser
    // case checks it (scripts/e2e/item-activity.mjs).
  } finally {
    await page.unmount();
    window.happyDOM.setViewport({ width: 1024 });
  }
});

test("a failed holder needs a look: pinned, marked failed in Sessions, and its message retried from the notice", async () => {
  const assistantId = "asst_failed";
  const ended = new Date(Date.now() - 5 * 60_000).toISOString();
  const failed = item("failed", {
    owner: "assistant",
    text: "Gemini 400 stopped the holder",
    assistantId,
    holderSessionId: "sess_holder",
    holder: {
      sessionId: "sess_holder",
      status: "completed",
      model: "gemini-3-pro",
      lastTurnFailed: true,
    },
    activity: {
      tier: "attention",
      reason: "holder_failed",
      since: ended,
      sessionId: "sess_holder",
    },
  });
  const inbox = [
    {
      id: "inb_failed",
      rootId: "inb_failed",
      channel: "web",
      messageId: "m1",
      text: "Go on with the guide",
      status: "resolved",
      resultStatus: "failed",
      sessionId: "sess_holder",
      revision: 4,
      inputId: "input_failed",
      itemId: "failed",
      createdAt: ended,
      updatedAt: ended,
    },
  ];
  window.localStorage.removeItem("foundry:items:details-column-open");
  calls.length = 0;
  answer = (method, url) => {
    if (method === "POST" && url.pathname.endsWith("/inbox/inb_failed/action"))
      return { ...inbox[0], status: "pending", revision: 5 };
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [failed], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/failed/thread"))
      return { sessions: [], earlier: [] };
    if (url.pathname.endsWith("/items/failed"))
      return { assistantId, item: failed, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    if (url.pathname === `/api/assistants/${assistantId}/inbox`) return inbox;
    return [];
  };
  window.happyDOM.setViewport({ width: 1500 });
  const page = await mount(AssistantItemsPage, {
    selectedItemId: failed.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
  });
  try {
    await openStream();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    const pinned = page.container.querySelector('[data-pinned="needs-you"]');
    assert.ok(pinned?.querySelector(`button[title="${failed.text}"]`));
    assert.match(pinned.textContent, /Run failed/);
    const article = page.container.querySelector("article");
    const holder = article.querySelector('a[href="/chats/sess_holder"]');
    assert.match(holder.textContent, /Last turn failed/);
    assert.equal(
      holder.querySelector("[data-session-status]").dataset.sessionStatus,
      "failed",
    );
    const notice = article.querySelector('[data-attention="holder_failed"]');
    assert.match(notice.textContent, /stopped with an error/);
    const retry = [...notice.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry the failed message",
    );
    assert.ok(retry, "the failed message can be retried from the notice");
    await act(async () => retry.click());
    const sent = calls.findLast(({ method }) => method === "POST");
    assert.equal(
      sent.path,
      `/api/assistants/${assistantId}/inbox/inb_failed/action`,
    );
    assert.equal(sent.body.action, "retry");
    assert.equal(sent.body.revision, 4);
  } finally {
    await page.unmount();
    window.happyDOM.setViewport({ width: 1024 });
  }
});

test("an item in trouble shows its Needs-you entry once: inside its attention notice, where the reply goes to the entry and Not needed dismisses it", async () => {
  const { ItemAttentionReply, ItemPendingCards } =
    await import("../src/features/pending/item-pending-cards.tsx");
  const assistantId = "asst_attention";
  const stuck = item("stuck", {
    owner: "assistant",
    text: "Send the routing accuracy weekly to the group",
    assistantId,
    activity: {
      tier: "attention",
      reason: "claimed_working_idle",
      since: nowIso,
    },
    needsYou: [
      {
        id: "pending_attention",
        source: "item_attention",
        title: "Send the routing accuracy weekly to the group",
        createdAt: nowIso,
      },
    ],
  });
  const entry = {
    id: "pending_attention",
    itemId: stuck.id,
    itemText: stuck.text,
    assistantId,
    source: "item_attention",
    rule: "claimed_working_idle",
    state: "open",
    handler: "person",
    title: stuck.text,
    excerpt:
      "It says work is under way, but no session is working on it. Its follower was told and it is still not back on track.",
    context: stuck.text,
    workspaceId: "ws_home",
    occurrences: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const replies = [];
  const states = [];
  const pending = {
    list: { items: [entry] },
    reply: async (target, text) => replies.push([target.id, text]),
    changeState: async (target, state) => states.push([target.id, state]),
    replySet: noop,
    retry: noop,
    decide: noop,
  };
  const drafts = new Map();
  answer = (method, url) => {
    if (method !== "GET") return undefined;
    if (url.pathname === "/api/personal-agent/items")
      return { items: [stuck], total: 1, offset: 0 };
    if (url.pathname.endsWith("/items/stuck/thread"))
      return { sessions: [], earlier: [] };
    if (url.pathname.endsWith("/items/stuck"))
      return { assistantId, item: stuck, events: [] };
    if (url.pathname === `/api/assistants/${assistantId}`)
      return {
        agent: {
          id: assistantId,
          workspaceId: "ws_items",
          settings: { timezone: "UTC" },
        },
      };
    if (url.pathname === `/api/assistants/${assistantId}/composer-skills`)
      return { workspaceId: "ws_items", native: [], projects: [] };
    return [];
  };
  window.happyDOM.setViewport({ width: 1500 });
  const page = await mount(AssistantItemsPage, {
    selectedItemId: stuck.id,
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces,
    renderNeedsYou: (shown, onChanged) =>
      createElement(ItemPendingCards, {
        drafts,
        item: shown,
        onChanged,
        onOpenSource() {},
        pending,
      }),
    renderAttentionReply: (shown, onChanged) =>
      createElement(ItemAttentionReply, {
        drafts,
        item: shown,
        onChanged,
        pending,
      }),
  });
  try {
    await openStream();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    const article = page.container.querySelector("article");
    assert.equal(
      article.querySelector('[aria-label="Needs you"]'),
      null,
      "no second Needs-you bar for the attention entry",
    );
    const notice = article.querySelector(
      '[data-attention="claimed_working_idle"]',
    );
    assert.ok(notice, "the attention notice");
    assert.equal(
      article.querySelectorAll("[data-attention]").length,
      1,
      "the item's trouble is said once",
    );
    const button = (name) =>
      [...notice.querySelectorAll("button")].find(
        (candidate) => candidate.textContent.trim() === name,
      );
    await act(async () => button("Reply…").click());
    const input = notice.querySelector("textarea");
    assert.ok(input, "the reply box opens inside the notice");
    assert.match(
      notice.textContent,
      /session following this item/,
      "it says where the reply goes",
    );
    await act(async () => {
      input.value = "Hold it until I confirm the numbers.";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () =>
      notice.querySelector('button[aria-label="Send"]').click(),
    );
    assert.deepEqual(replies, [
      ["pending_attention", "Hold it until I confirm the numbers."],
    ]);
    assert.equal(notice.querySelector("textarea"), null);
    await act(async () => button("Not for me").click());
    assert.deepEqual(states, [["pending_attention", "dismissed"]]);
  } finally {
    await page.unmount();
    window.happyDOM.setViewport({ width: 1024 });
  }
});
