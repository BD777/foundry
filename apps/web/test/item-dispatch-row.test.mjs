// An item's dispatched step that no session took yet (DEV-420): the detail
// names it instead of claiming the item is in progress, and the person can
// open the conversation it waits on, cancel it, or retry it once it failed.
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
const { ItemSessions } =
  await import("../src/features/personal-agent/item-sessions.tsx");
const { ItemDetail } =
  await import("../src/features/personal-agent/items-detail.tsx");

globalThis.EventSource = class {
  addEventListener() {}
  close() {}
};

const calls = [];
// A POST the server refuses, when set: its error text.
let refusal = "";
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "https://foundry.example");
  const method = (init.method ?? "GET").toUpperCase();
  calls.push({
    method,
    path: url.pathname,
    body: init.body ? JSON.parse(init.body) : undefined,
  });
  if (method === "POST" && refusal)
    return new Response(JSON.stringify({ error: refusal }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    });
  if (method === "POST")
    return new Response(
      JSON.stringify({ id: "paop_next", status: "pending" }),
      {
        status: 202,
        headers: { "Content-Type": "application/json" },
      },
    );
  return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
};

const now = Date.now();
const minutesAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();

function operation(status, fields = {}) {
  return {
    id: "paop_1",
    itemId: "pai_1",
    intentRevision: 2,
    stepKey: "revise-guide",
    workspaceId: "ws_a",
    sourceSessionId: "sess_holder",
    inputId: "input_1",
    status,
    revision: 7,
    createdAt: minutesAgo(11),
    updatedAt: minutesAgo(0),
    ...fields,
  };
}

function item(fields = {}) {
  return {
    id: "pai_1",
    intentRevision: 2,
    revision: 4,
    owner: "assistant",
    text: "load the lottery tables into Hive",
    remind: false,
    status: "open",
    createdAt: minutesAgo(60),
    updatedAt: minutesAgo(1),
    helpers: [],
    plan: { mode: "execute", progress: "working" },
    ...fields,
  };
}

async function mount(component, props) {
  liveStore.clear();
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

const button = (container, label) =>
  [...container.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );

test("a held-up step names its reason, its wait and the conversation it waits on, and cancels", async () => {
  calls.length = 0;
  let changed = 0;
  const page = await mount(ItemSessions, {
    helpers: [],
    assistantId: "asst_1",
    dispatch: operation("waiting", {
      reason: "existing_owner_conflict",
      conflictSessionId: "sess_old",
      waitingSince: minutesAgo(10),
      attempts: 6,
    }),
    onChanged: async () => {
      changed++;
    },
  });
  const text = page.container.textContent;
  assert.match(text, /Step revise-guide/);
  assert.match(text, /Waited 10 min · attempt 6/);
  assert.match(
    text,
    /Another conversation executing this item is still running/,
  );
  assert.ok(button(page.container, "Open the blocking conversation"));
  assert.equal(button(page.container, "Retry step"), undefined);
  await act(async () => button(page.container, "Cancel step").click());
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    path: "/api/assistants/asst_1/operations/paop_1/cancel-pending",
    body: { revision: 7 },
  });
  assert.equal(changed, 1);
  await page.unmount();
});

test("a failed step offers a retry, and a step being sent offers nothing to press", async () => {
  calls.length = 0;
  const failed = await mount(ItemSessions, {
    helpers: [],
    assistantId: "asst_1",
    dispatch: operation("failed", {
      reason: "existing_owner_busy",
      conflictSessionId: "sess_busy",
    }),
    onChanged: async () => {},
  });
  assert.equal(button(failed.container, "Cancel step"), undefined);
  await act(async () => button(failed.container, "Retry step").click());
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    path: "/api/assistants/asst_1/operations/paop_1/retry",
    body: { revision: 7 },
  });
  await failed.unmount();
  const sending = await mount(ItemSessions, {
    helpers: [],
    dispatch: operation("dispatching"),
  });
  assert.equal(sending.container.querySelectorAll("button").length, 0);
  assert.match(sending.container.textContent, /Step revise-guide/);
  await sending.unmount();
});

test("the item's header says what the server's activity says, never the plan's word alone", async () => {
  const props = (operations, fields) => ({
    assistantId: "asst_1",
    detail: { assistantId: "asst_1", item: item(fields), events: [] },
    onOpenPanel: () => {},
    onOpenAssistant: () => {},
    workspaces: [],
    workspacesLoaded: true,
    onChanged: async () => {},
    onDeleted: () => {},
    operations,
  });
  const header = (view) =>
    view.container.querySelector("header [data-activity]");
  const idle = await mount(
    ItemDetail,
    props([], { activity: { tier: "quiet", reason: "paused" } }),
  );
  assert.equal(header(idle).textContent, "Paused");
  assert.doesNotMatch(idle.container.textContent, /In progress|Working/);
  await idle.unmount();
  const held = await mount(
    ItemDetail,
    props([operation("waiting", { reason: "existing_owner_conflict" })], {
      activity: { tier: "running", reason: "dispatching" },
    }),
  );
  assert.equal(header(held).textContent, "Sending a step");
  assert.match(held.container.textContent, /Step revise-guide/);
  await held.unmount();
  // An operation the activity does not speak of is not shown.
  const running = await mount(
    ItemDetail,
    props([operation("failed", { reason: "existing_owner_busy" })], {
      activity: {
        tier: "running",
        reason: "helper_running",
        sessionId: "sess_h",
      },
      helpers: [
        {
          sessionId: "sess_h",
          title: "helper",
          status: "running",
          readOnly: false,
        },
      ],
    }),
  );
  assert.equal(header(running).textContent, "Helper working");
  assert.ok(header(running).querySelector("[data-running]"));
  assert.doesNotMatch(running.container.textContent, /Step revise-guide/);
  await running.unmount();
});

test("a step cancelled before it ran needs a look: the header explains, the row shows the cancel and its reason", async () => {
  const view = await mount(ItemDetail, {
    assistantId: "asst_1",
    detail: {
      assistantId: "asst_1",
      item: item({
        activity: { tier: "attention", reason: "dispatch_cancelled" },
      }),
      events: [],
    },
    onOpenPanel: () => {},
    onOpenAssistant: () => {},
    workspaces: [],
    workspacesLoaded: true,
    onChanged: async () => {},
    onDeleted: () => {},
    operations: [operation("cancelled", { reason: "intent_changed" })],
  });
  try {
    const attention = view.container.querySelector(
      '[data-attention="dispatch_cancelled"]',
    );
    assert.ok(attention, "the attention notice shows");
    assert.match(attention.textContent, /Step cancelled/);
    assert.match(attention.textContent, /cancelled before it ran/);
    assert.ok(button(attention, "Ask the assistant to continue"));
    const row = view.container.querySelector('[data-operation="paop_1"]');
    assert.match(row.textContent, /Step revise-guide/);
    assert.match(row.textContent, /Cancelled/);
    assert.equal(button(row, "Retry step"), undefined);
  } finally {
    await view.unmount();
  }
});

test("a failed step's notice retries it through the operation retry", async () => {
  calls.length = 0;
  const view = await mount(ItemDetail, {
    assistantId: "asst_1",
    detail: {
      assistantId: "asst_1",
      item: item({
        activity: { tier: "attention", reason: "dispatch_failed" },
      }),
      events: [],
    },
    onOpenPanel: () => {},
    onOpenAssistant: () => {},
    workspaces: [],
    workspacesLoaded: true,
    onChanged: async () => {},
    onDeleted: () => {},
    operations: [operation("failed", { reason: "existing_owner_busy" })],
  });
  try {
    const attention = view.container.querySelector(
      '[data-attention="dispatch_failed"]',
    );
    assert.match(attention.textContent, /Step didn't start/);
    await act(async () => button(attention, "Retry step").click());
    assert.deepEqual(calls.at(-1), {
      method: "POST",
      path: "/api/assistants/asst_1/operations/paop_1/retry",
      body: { revision: 7 },
    });
  } finally {
    await view.unmount();
  }
});

test("a refused cancel shows why and reads the step again, so the next press acts on its latest revision", async () => {
  calls.length = 0;
  refusal = "personal agent revision changed";
  let changed = 0;
  const page = await mount(ItemSessions, {
    helpers: [],
    assistantId: "asst_1",
    dispatch: operation("waiting", { reason: "existing_owner_busy" }),
    onChanged: async () => {
      changed++;
    },
  });
  try {
    await act(async () => button(page.container, "Cancel step").click());
    assert.equal(
      calls.at(-1).path,
      "/api/assistants/asst_1/operations/paop_1/cancel-pending",
    );
    assert.equal(changed, 1);
    assert.match(
      page.container.querySelector('[role="alert"]')?.textContent ?? "",
      /revision changed/,
    );
  } finally {
    refusal = "";
    await page.unmount();
  }
});
