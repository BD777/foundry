// The person's star and the open items' view (2026-12-17): starred items
// pinned under 「Needs you」, the rest by date or by home workspace, only the
// starred ones on request, a row's context menu that stars, and the view
// remembered on this device.
process.env.TZ = "Asia/Shanghai";

import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window } = await setupDom({ url: "https://foundry.example/items" });
const { liveStore } = await import("../src/live/index.ts");
const { ItemsList } =
  await import("../src/features/personal-agent/items-list.tsx");
const { AssistantItemsPage } =
  await import("../src/features/personal-agent/items-page.tsx");
const { groupByWorkspace, splitByStar } =
  await import("../src/features/personal-agent/items-model.ts");
const { itemsViewStorageKey } =
  await import("../src/features/personal-agent/items-view.ts");

globalThis.EventSource = class {
  addEventListener() {}
  removeEventListener() {}
  close() {}
};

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
  const value = answer(method, url, init);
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

const hoursAgo = (hours) =>
  new Date(Date.now() - hours * 60 * 60_000).toISOString();

function item(id, fields = {}) {
  return {
    id,
    intentRevision: 1,
    revision: 1,
    owner: "person",
    text: `item ${id}`,
    remind: false,
    status: "open",
    createdAt: hoursAgo(100),
    updatedAt: hoursAgo(1),
    helpers: [],
    ...fields,
  };
}

const asks = { tier: "you", reason: "request" };

// The page's order from the server (starredFirst): starred first, each part
// newest updated first.
const fixture = [
  item("star-asks", {
    text: "starred and asking",
    starred: true,
    starredAt: hoursAgo(5),
    updatedAt: hoursAgo(0.02),
    activity: asks,
    homeWorkspaceId: "ws_docs",
  }),
  item("star-old", {
    text: "an old starred item",
    starred: true,
    starredAt: hoursAgo(2),
    updatedAt: hoursAgo(24 * 20),
    homeWorkspaceId: "ws_home",
  }),
  item("docs-new", {
    text: "fresh docs work",
    updatedAt: hoursAgo(0.05),
    homeWorkspaceId: "ws_docs",
  }),
  item("inbox", { text: "something in the inbox", updatedAt: hoursAgo(0.1) }),
  item("home-old", {
    text: "older foundry work",
    updatedAt: hoursAgo(30),
    homeWorkspaceId: "ws_home",
  }),
];

async function mount(component, props) {
  liveStore.clear();
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const { createRoot } = await import("react-dom/client");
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

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

const sections = (container) =>
  [...container.querySelectorAll("section[aria-label]")].map((section) => ({
    label: section.getAttribute("aria-label"),
    pinned: section.getAttribute("data-pinned") ?? "",
    titles: [...section.querySelectorAll("button[title]")].map((row) =>
      row.getAttribute("title"),
    ),
  }));

const listProps = (overrides = {}) => ({
  items: fixture,
  workspaces,
  busyId: "",
  onOpen: () => {},
  onTick: () => {},
  ...overrides,
});

test("the model groups by home workspace, most recent first, and splits by star", () => {
  const groups = groupByWorkspace(fixture.slice(2));
  assert.deepEqual(
    groups.map((group) => [
      group.workspaceId,
      group.items.map((entry) => entry.id),
    ]),
    [
      ["ws_docs", ["docs-new"]],
      ["", ["inbox"]],
      ["ws_home", ["home-old"]],
    ],
  );
  const { starred, rest } = splitByStar(fixture);
  assert.deepEqual(
    starred.map((entry) => entry.id),
    ["star-asks", "star-old"],
  );
  assert.equal(rest.length, 3);
});

test("by date: Needs you, then Starred (not what needs you), then the days", async () => {
  const page = await mount(ItemsList, listProps({ pinStarred: true }));
  const shown = sections(page.container);
  assert.deepEqual(shown[0], {
    label: "Needs you",
    pinned: "needs-you",
    titles: ["starred and asking"],
  });
  assert.deepEqual(shown[1], {
    label: "Starred",
    pinned: "starred",
    titles: ["an old starred item"],
  });
  assert.equal(shown[2].label, "Today");
  assert.deepEqual(shown[2].titles, [
    "fresh docs work",
    "something in the inbox",
  ]);
  assert.ok(shown.slice(2).every((section) => section.pinned === ""));
  // A starred item that needs the person keeps its star there.
  const asking = page.container.querySelector(
    'button[title="starred and asking"]',
  );
  assert.ok(asking.querySelector('[role="img"][aria-label="Starred"]'));
  assert.equal(
    page.container.querySelector(
      'button[title="fresh docs work"] [data-starred]',
    ),
    null,
  );
  await page.unmount();
});

test("by workspace: the pinned groups stay on top; the rest by home, inbox named", async () => {
  const page = await mount(
    ItemsList,
    listProps({ pinStarred: true, groupBy: "workspace" }),
  );
  assert.deepEqual(
    sections(page.container).map(({ label, titles }) => [label, titles]),
    [
      ["Needs you", ["starred and asking"]],
      ["Starred", ["an old starred item"]],
      ["Docs", ["fresh docs work"]],
      ["Assistant's inbox", ["something in the inbox"]],
      ["Foundry", ["older foundry work"]],
    ],
  );
  await page.unmount();
});

test("without pinStarred (other tabs) starred items stay in their day, with their mark", async () => {
  const page = await mount(ItemsList, listProps());
  const shown = sections(page.container);
  assert.equal(
    shown.some((section) => section.pinned === "starred"),
    false,
  );
  assert.ok(
    page.container.querySelector(
      'button[title="an old starred item"] [data-starred]',
    ),
  );
  await page.unmount();
});

function contextMenu(row) {
  return act(async () => {
    row.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }),
    );
  });
}

const menuItems = () =>
  [...window.document.querySelectorAll('[role="menuitem"]')].map((node) =>
    node.textContent.trim(),
  );

async function closeMenus() {
  await act(async () =>
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await settle();
}

test("a row's context menu stars and unstars", async () => {
  const starredCalls = [];
  const page = await mount(
    ItemsList,
    listProps({
      pinStarred: true,
      onStar: (target, starred) => starredCalls.push([target.id, starred]),
    }),
  );
  await contextMenu(
    page.container.querySelector('button[title="fresh docs work"]'),
  );
  assert.deepEqual(menuItems(), ["Star"]);
  await act(async () =>
    window.document.querySelector('[role="menuitem"]').click(),
  );
  await settle();
  await contextMenu(
    page.container.querySelector('button[title="an old starred item"]'),
  );
  assert.deepEqual(menuItems(), ["Unstar"]);
  await act(async () =>
    window.document.querySelector('[role="menuitem"]').click(),
  );
  await settle();
  assert.deepEqual(starredCalls, [
    ["docs-new", true],
    ["star-old", false],
  ]);
  await closeMenus();
  await page.unmount();
});

async function openViewMenu(container) {
  const trigger = container.querySelector('button[aria-label="View options"]');
  assert.ok(trigger, "the view button shows beside the search");
  await act(async () => {
    trigger.dispatchEvent(
      new window.PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    trigger.click();
  });
  await settle();
}

function menuEntry(role, label) {
  return [...window.document.querySelectorAll(`[role="${role}"]`)].find(
    (node) => node.textContent.trim() === label,
  );
}

test("the page asks for starred first, groups by workspace, shows only starred, and remembers the view", async () => {
  window.localStorage.removeItem(itemsViewStorageKey);
  window.history.replaceState(null, "", "/items");
  answer = (method, url) => {
    if (
      method === "PUT" &&
      url.pathname.startsWith("/api/personal-agent/items/")
    )
      return { ...fixture[2], starred: true, starredAt: hoursAgo(0) };
    if (method !== "GET" || url.pathname !== "/api/personal-agent/items")
      return undefined;
    const only = url.searchParams.get("starred") === "true";
    const items = only ? fixture.filter((entry) => entry.starred) : fixture;
    return { items, total: items.length, offset: 0 };
  };
  calls.length = 0;
  const props = { onSelectItem() {}, onOpenAssistant() {}, workspaces };
  let page = await mount(AssistantItemsPage, props);
  await settle();
  const lastRead = () =>
    calls.findLast(
      (call) =>
        call.method === "GET" && call.path === "/api/personal-agent/items",
    );
  assert.equal(lastRead().query.get("starredFirst"), "true");
  assert.equal(lastRead().query.has("starred"), false);
  assert.deepEqual(
    sections(page.container)
      .slice(0, 2)
      .map((section) => section.label),
    ["Needs you", "Starred"],
  );

  // Starring from the row's menu saves the star alone.
  await contextMenu(
    page.container.querySelector('button[title="fresh docs work"]'),
  );
  await act(async () => menuEntry("menuitem", "Star").click());
  await settle();
  const put = calls.findLast((call) => call.method === "PUT");
  assert.equal(put.path, "/api/personal-agent/items/docs-new");
  assert.deepEqual(put.body, { starred: true });
  await closeMenus();

  await openViewMenu(page.container);
  assert.equal(
    menuEntry("menuitemradio", "Date").getAttribute("aria-checked"),
    "true",
  );
  await act(async () => menuEntry("menuitemradio", "Workspace").click());
  await settle();
  assert.deepEqual(
    sections(page.container).map((section) => section.label),
    ["Needs you", "Starred", "Docs", "Assistant's inbox", "Foundry"],
  );
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(itemsViewStorageKey)),
    {
      groupBy: "workspace",
      onlyStarred: false,
    },
  );
  assert.equal(
    new URL(window.location.href).searchParams.get("group"),
    "workspace",
  );

  await openViewMenu(page.container);
  await act(async () => menuEntry("menuitemcheckbox", "Only starred").click());
  await settle();
  assert.equal(lastRead().query.get("starred"), "true");
  assert.equal(lastRead().query.has("starredFirst"), false);
  // Only starred: no Starred group of its own, the items by their home.
  assert.deepEqual(
    sections(page.container).map(({ label, titles }) => [label, titles]),
    [
      ["Needs you", ["starred and asking"]],
      ["Foundry", ["an old starred item"]],
    ],
  );
  assert.equal(new URL(window.location.href).searchParams.get("starred"), "1");
  await closeMenus();
  await page.unmount();

  // This device remembers the view the next time the page opens.
  window.history.replaceState(null, "", "/items");
  calls.length = 0;
  page = await mount(AssistantItemsPage, props);
  await settle();
  assert.equal(lastRead().query.get("starred"), "true");
  assert.equal(
    page.container
      .querySelector('button[aria-label="View options"]')
      .getAttribute("data-changed"),
    "true",
  );
  await page.unmount();

  // A link's parameters win over the remembered view.
  window.history.replaceState(null, "", "/items?group=date&starred=0");
  calls.length = 0;
  page = await mount(AssistantItemsPage, props);
  await settle();
  assert.equal(lastRead().query.get("starredFirst"), "true");
  assert.deepEqual(
    sections(page.container)
      .slice(0, 3)
      .map((section) => section.label),
    ["Needs you", "Starred", "Today"],
  );
  await page.unmount();
  window.localStorage.removeItem(itemsViewStorageKey);
});

test("only starred with nothing starred says how to star", async () => {
  const page = await mount(
    ItemsList,
    listProps({ items: [], emptyStarred: true, narrowed: true }),
  );
  assert.match(page.container.textContent, /No starred items/);
  assert.match(page.container.textContent, /right-click, or press and hold/);
  await page.unmount();
});
