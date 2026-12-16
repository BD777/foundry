// DEV-414: an item and the Assistant home message it came from link to each
// other. The item's conversation opens with where the message was sent; the
// home message names the items it started; a link to a home message opens
// the home at it.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, Fragment } from "react";
import { setupDom } from "./harness/dom.mjs";

const dom = await setupDom({
  url: "https://foundry.example/assistants/asst_1?message=sess_b%3Ain_b",
});
const { homeSourceRow, loneHomeSource, trackedItemsByMessage } =
  await import("../src/features/personal-agent/assistant-conversation.tsx");
const { TurnHandoffRows } =
  await import("../src/components/conversation/turn-handoff-rows.tsx");
const { useHomeMessageFocus } =
  await import("../src/features/personal-agent/use-home-message-focus.ts");

const longTitle =
  "Blinklet 识图从 Codex 订阅切换为 agy acp，并评估选型模型与思考强度（neon low / medium / high 与更低一档的速度、准确率、额度性价比）";

test("an item from a home message opens with when it was sent and a link there", async () => {
  const row = homeSourceRow("asst_1", {
    sessionId: "sess_home",
    inputId: "in_1",
    sentAt: "2026-12-09T15:00:32Z",
  });
  assert.equal(row.kind, "boundary");
  const view = await dom.mount(createElement(Fragment, null, row.text));
  try {
    const text = view.container.textContent;
    assert.match(
      text,
      /^You sent this from the Assistant home · .+ — open there$/,
    );
    const link = view.container.querySelector("a");
    assert.equal(link.textContent, "open there");
    assert.equal(
      link.getAttribute("href"),
      "/assistants/asst_1?message=sess_home%3Ain_1",
    );
  } finally {
    await view.unmount();
  }
});

test("a source row alone goes into the empty notice, not the transcript", () => {
  const row = homeSourceRow("asst_1", {
    sessionId: "sess_home",
    inputId: "in_1",
    sentAt: "2026-12-09T15:00:32Z",
  });
  assert.equal(loneHomeSource([row]), row);
  assert.equal(loneHomeSource([]), undefined);
  assert.equal(
    loneHomeSource([row, { id: "sess_x:in_2", role: "user", text: "hi" }]),
    undefined,
  );
});

test("a home message names each item that came from it, not the open one", () => {
  const item = (id, text, sessionId, inputId) => ({
    id,
    text,
    sourceSessionId: sessionId,
    sourceInputId: inputId,
  });
  const byMessage = trackedItemsByMessage(
    [
      item("pai_1", longTitle, "sess_home", "in_1"),
      item("pai_2", "Second item from the same message", "sess_home", "in_1"),
      item("pai_3", "From another message", "sess_home", "in_2"),
      item("pai_open", "The item being read", "sess_home", "in_3"),
      item("pai_4", "No source message", undefined, undefined),
    ],
    "pai_open",
    (key) => key,
  );
  assert.deepEqual(
    byMessage.get("sess_home:in_1").map((row) => [row.kind, row.itemId]),
    [
      ["tracked_item", "pai_1"],
      ["tracked_item", "pai_2"],
    ],
  );
  assert.equal(byMessage.get("sess_home:in_2").length, 1);
  assert.equal(byMessage.has("sess_home:in_3"), false);
  assert.equal(byMessage.size, 2);
});

const trackedRow = (id, title) => ({
  id: `tracked-item:${id}`,
  kind: "tracked_item",
  itemId: id,
  itemTitle: title,
});

test("a tracked item row is one cut line with the whole title in its tooltip", async () => {
  const view = await dom.mount(
    createElement(TurnHandoffRows, {
      handoffs: [trackedRow("pai_1", longTitle)],
    }),
  );
  try {
    assert.equal(view.container.textContent, `Tracked as item${longTitle}`);
    const link = view.container.querySelector("a");
    assert.equal(link.getAttribute("href"), "/items/pai_1");
    assert.equal(link.getAttribute("title"), longTitle);
    assert.match(link.querySelector("span").className, /\btruncate\b/);
  } finally {
    await view.unmount();
  }
});

test("two items stay two rows; more fold under one summary", async () => {
  const two = await dom.mount(
    createElement(TurnHandoffRows, {
      handoffs: [trackedRow("pai_1", "First"), trackedRow("pai_2", "Second")],
    }),
  );
  try {
    assert.equal(two.container.querySelectorAll("details").length, 0);
    assert.equal(two.container.querySelectorAll("a").length, 2);
  } finally {
    await two.unmount();
  }
  const three = await dom.mount(
    createElement(TurnHandoffRows, {
      handoffs: [
        {
          id: "call_1",
          kind: "send_message",
          sessionId: "sess_x",
          title: "Helper",
        },
        trackedRow("pai_1", "First"),
        trackedRow("pai_2", "Second"),
        trackedRow("pai_3", longTitle),
      ],
    }),
  );
  try {
    const details = three.container.querySelectorAll("details");
    assert.equal(details.length, 1);
    assert.equal(
      details[0].querySelector("summary").textContent,
      "Tracked as 3 items",
    );
    assert.deepEqual(
      [...details[0].querySelectorAll("a")].map((link) =>
        link.getAttribute("href"),
      ),
      ["/items/pai_1", "/items/pai_2", "/items/pai_3"],
    );
    assert.match(three.container.textContent, /^Messaged/);
  } finally {
    await three.unmount();
  }
});

async function focusOn(conversation) {
  const seen = {};
  function Harness() {
    Object.assign(seen, useHomeMessageFocus(conversation));
    return null;
  }
  const view = await dom.mount(createElement(Harness));
  await act(async () => {});
  return { seen, view };
}

function conversationWith({
  lines = [],
  scoped = [],
  shown = [],
  olderPages = {},
} = {}) {
  const calls = { loadEarlier: 0, seek: [] };
  return {
    calls,
    state: "ready",
    lines,
    sessionIds: new Set(scoped),
    shownSessionIds: shown,
    history: {
      state: {
        loading: false,
        slow: false,
        failed: false,
        earlier: olderPages,
        loadingEarlier: false,
        earlierFailed: false,
      },
      moreEarlier: scoped.length > shown.length,
      loadEarlier: () => {
        calls.loadEarlier += 1;
      },
      retry: () => {},
    },
    seekMessage: (messageId) => calls.seek.push(messageId),
  };
}

const setUrl = (search) =>
  dom.window.history.replaceState(null, "", `/assistants/asst_1${search}`);

test("a link to a home message scrolls once its part has settled", async () => {
  setUrl("?message=sess_b%3Ain_b");
  const conversation = conversationWith({
    lines: [{ id: "sess_b:in_b", role: "person", text: "hi" }],
    scoped: ["sess_b"],
    shown: ["sess_b"],
  });
  const { seen, view } = await focusOn(conversation);
  try {
    assert.equal(seen.focusMessageId, "", "not while the part may still move");
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    assert.equal(seen.focusMessageId, "sess_b:in_b");
    assert.equal(conversation.calls.loadEarlier, 0);
  } finally {
    await view.unmount();
  }
});

test("a link to an earlier part of the home opens earlier parts", async () => {
  setUrl("?message=sess_a%3Ain_a");
  const conversation = conversationWith({
    scoped: ["sess_a", "sess_b"],
    shown: ["sess_b"],
  });
  const { seen, view } = await focusOn(conversation);
  try {
    assert.equal(conversation.calls.loadEarlier, 1);
    assert.equal(dom.window.location.search, "?message=sess_a%3Ain_a");
  } finally {
    await view.unmount();
  }
});

test("a link to an older message of a part shown reads back to it", async () => {
  setUrl("?message=sess_b%3Ain_old");
  const conversation = conversationWith({
    scoped: ["sess_b"],
    shown: ["sess_b"],
    olderPages: { sess_b: "cursor_b" },
  });
  const { view } = await focusOn(conversation);
  try {
    assert.deepEqual(conversation.calls.seek, ["in_old"]);
    assert.equal(conversation.calls.loadEarlier, 0);
    assert.equal(dom.window.location.search, "?message=sess_b%3Ain_old");
  } finally {
    await view.unmount();
  }
});

test("a link to a message the home does not hold ends its request", async () => {
  setUrl("?message=sess_gone%3Ain_x");
  const conversation = conversationWith({
    scoped: ["sess_b"],
    shown: ["sess_b"],
  });
  const { seen, view } = await focusOn(conversation);
  try {
    assert.equal(seen.focusMessageId, "");
    assert.equal(conversation.calls.loadEarlier, 0);
    assert.equal(dom.window.location.search, "");
  } finally {
    await view.unmount();
  }
});
