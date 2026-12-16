// Opening an item on a slow link: everything it shows is asked for at once,
// nothing waits for the assistant's own read, nothing is read twice and
// nothing the person may never use (the composer's skills) is read at all.

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, mount } = await setupDom({
  url: "https://foundry.example/items",
});
const { liveStore } = await import("../src/live/index.ts");
const { clearAssistantThreads } =
  await import("../src/features/personal-agent/assistant-threads.ts");
const { AssistantItemsPage } =
  await import("../src/features/personal-agent/items-page.tsx");
after(() => clearAssistantThreads());

let source;
let sequence = 0;
globalThis.EventSource = class {
  constructor() {
    source = this;
  }
  addEventListener() {}
  close() {}
};
function emit(type, payload) {
  source.onmessage?.({
    lastEventId: `ep-${++sequence}`,
    data: JSON.stringify({ type, payload }),
  });
}
const settle = (ms = 30) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

const assistantId = "asst_first";
const now = new Date(Date.now() - 60_000).toISOString();
const opened = {
  id: "pai_first",
  assistantId,
  intentRevision: 1,
  revision: 1,
  owner: "assistant",
  text: "First open on a slow link",
  remind: false,
  status: "open",
  createdAt: now,
  updatedAt: now,
  holderSessionId: "sess_holder",
  helpers: [{ sessionId: "sess_helper", title: "helper", status: "running" }],
};
const holder = {
  id: "sess_holder",
  workspaceId: "ws_assistant",
  role: "personal_agent",
  status: "completed",
  startedAt: now,
  lastActivityAt: now,
  input: { id: "input_holder", prompt: "Look into it", at: now },
  events: [],
};

// Every request, with the overview held until the test lets it answer.
const calls = [];
let releaseOverview;
const overviewHeld = new Promise((resolve) => {
  releaseOverview = resolve;
});
function answer(url) {
  const path = url.pathname;
  if (path === "/api/personal-agent/items")
    return { items: [opened], total: 1, offset: 0 };
  if (path === `/api/personal-agent/items/${opened.id}`)
    return { assistantId, item: opened, events: [] };
  if (path === `/api/assistants/${assistantId}/items/${opened.id}/thread`)
    return { sessions: [holder], earlier: [] };
  if (path === `/api/assistants/${assistantId}/composer-skills`)
    return { workspaceId: "ws_assistant", native: [], projects: [] };
  if (path === `/api/assistants/${assistantId}`)
    return overviewHeld.then(() => ({
      agent: {
        id: assistantId,
        userId: "usr_person",
        workspaceId: "ws_assistant",
        settings: { timezone: "UTC", revision: 1 },
      },
      homeDeviceOnline: true,
    }));
  return [];
}
globalThis.fetch = async (input) => {
  const url = new URL(String(input), "https://foundry.example");
  calls.push(`${url.pathname}${url.search}`);
  const body = await answer(url);
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
const reads = (pattern) => calls.filter((path) => pattern.test(path));

test("a first open reads its detail, conversation, inbox, breaks and runs at once, without waiting for the assistant or reading its skills", async () => {
  liveStore.clear();
  clearAssistantThreads();
  window.happyDOM.setViewport({ width: 1500 });
  const props = {
    onSelectItem() {},
    onOpenAssistant() {},
    workspaces: [],
  };
  const page = await mount(createElement(AssistantItemsPage, props));
  try {
    source?.onopen?.();
    await settle();
    assert.ok(page.container.querySelector(`button[title="${opened.text}"]`));

    // The person opens the row: what the item shows is asked for together.
    calls.length = 0;
    await page.rerender(
      createElement(AssistantItemsPage, {
        ...props,
        selectedItemId: opened.id,
      }),
    );
    await settle();
    const base = `/api/assistants/${assistantId}`;
    assert.deepEqual(
      [
        reads(/^\/api\/personal-agent\/items\/pai_first$/).length,
        reads(/\/items\/pai_first\/thread/).length,
        reads(/\/inbox\?itemId=pai_first/).length,
        reads(/\/conversation-breaks$/).length,
        reads(/\/operations\?view=list&itemId=pai_first$/).length,
      ],
      [1, 1, 1, 1, 1],
      `first open read: ${calls.join(", ")}`,
    );
    assert.ok(
      calls.some((path) => path.startsWith(`${base}/inbox`)),
      "the inbox is the item's assistant's",
    );
    // The assistant was kept for the rows shown: opening reads it no more.
    assert.equal(reads(new RegExp(`^${base}$`)).length, 0, calls.join(", "));
    assert.deepEqual(reads(/composer-skills/), []);
    assert.deepEqual(reads(/^\/api\/personal-agent\/operations/), []);

    // The conversation and its composer show while the assistant's read is
    // still on its way.
    const chat = page.container.querySelector(
      '[aria-label="Item conversation"]',
    );
    assert.ok(chat.querySelector("textarea"), "the composer shows");
    assert.equal(chat.querySelector('[role="status"][aria-busy]'), null);

    // Nothing reads the skills until the person writes.
    await act(async () => releaseOverview());
    await settle();
    assert.deepEqual(reads(/composer-skills/), []);
    const composer = chat.querySelector("textarea");
    await act(async () => {
      composer.focus();
      composer.dispatchEvent(new window.FocusEvent("focus"));
    });
    await settle();
    assert.equal(reads(/composer-skills/).length, 1, calls.join(", "));

    // Streamed events of its sessions, another helper of the account, and
    // an answer of another item read nothing of this one.
    calls.length = 0;
    await act(async () => {
      emit("agent_session_event", {
        id: "evt_1",
        sessionId: "sess_holder",
        at: now,
        label: "Tool call",
        level: "info",
      });
      emit("agent_session_completed", {
        ...holder,
        id: "sess_elsewhere",
        parentSessionId: "sess_someone_else",
      });
      emit("account_data_changed", {
        resources: ["assistantItems", "assistantOperations"],
        changedItemIds: ["pai_other"],
        itemsInPlace: true,
      });
    });
    await settle(600);
    assert.deepEqual(
      calls.filter(
        (path) =>
          path.startsWith("/api/personal-agent/items") ||
          path.includes("/operations"),
      ),
      [],
    );

    // Its own helper ending reads the item once.
    await act(async () => {
      emit("agent_session_completed", {
        ...holder,
        id: "sess_helper",
        parentSessionId: "sess_holder",
      });
    });
    await settle(600);
    assert.equal(
      reads(/^\/api\/personal-agent\/items\/pai_first$/).length,
      1,
      calls.join(", "),
    );
  } finally {
    await page.unmount();
    window.happyDOM.setViewport({ width: 1024 });
    liveStore.clear();
  }
});
