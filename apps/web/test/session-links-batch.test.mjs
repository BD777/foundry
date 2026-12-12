import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { act, createElement } from "react";
import { mockJsonFetch, setupDom } from "./harness/dom.mjs";

const { mount } = await setupDom({ language: null });
Object.defineProperty(globalThis, "BroadcastChannel", {
  configurable: true,
  value: undefined,
});
let stream;
let streamed = 0;
// Never opened: a first open counts as a resync and reads every entry
// again, which these tests do not exercise. Messages arrive regardless.
globalThis.EventSource = class {
  readyState = 1;
  constructor() {
    stream = this;
  }
  addEventListener() {}
  close() {}
};
function emit(type, payload) {
  stream.onmessage?.({
    lastEventId: `ep-${++streamed}`,
    data: JSON.stringify({ type, payload }),
  });
}
const { useSessionLinks } =
  await import("../src/features/chat/session/use-session-links.ts");

const settle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 300)));

function Names({ ids, seen }) {
  seen.current = useSessionLinks(ids);
  return null;
}

// DEV-395: many chats name the same sessions. One batch read names every
// linked session the page shows, a session the person may not view is named
// nothing, and a change to one is read for that one alone (live/ sessionLink).
// Nothing a test leaves held in the live store keeps the process alive.
afterEach(async () => (await import("../src/live/index.ts")).liveStore.clear());

test("linked sessions are named by one batch read and follow their changes", async () => {
  let title = "Alpha";
  const fetch = mockJsonFetch((method, url) => {
    if (method === "GET" && url.pathname === "/api/agent-sessions/links") {
      const ids = url.searchParams.get("ids").split(",");
      const all = {
        sess_a: { id: "sess_a", workspaceId: "ws_1", title },
        sess_b: { id: "sess_b", workspaceId: "ws_1", title: "Beta" },
      };
      return {
        links: Object.fromEntries(
          ids.filter((id) => all[id]).map((id) => [id, all[id]]),
        ),
        missing: ids.filter((id) => !all[id]),
      };
    }
    return undefined;
  });
  const first = {};
  const second = {};
  const ids = ["sess_a", "sess_b", "sess_hidden"];
  const shared = ["sess_a", "sess_b"];
  const view = await mount(
    createElement(
      "div",
      null,
      createElement(Names, { ids, seen: first }),
      createElement(Names, { ids: shared, seen: second }),
    ),
  );
  try {
    await settle();
    assert.equal(fetch.calls.length, 1, "one batch for both readers");
    assert.deepEqual(fetch.calls[0].query.get("ids")?.split(","), ids);
    assert.equal(first.current.get("sess_a")?.title, "Alpha");
    assert.equal(second.current.get("sess_b")?.title, "Beta");
    assert.equal(first.current.get("sess_hidden"), null);

    // Nothing announced: no reads, however long the page stays.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    assert.equal(fetch.calls.length, 1);

    title = "Renamed";
    await act(async () =>
      emit("chat_titles_changed", {
        workspaceId: "ws_1",
        titles: [{ chatId: "sess_a", title, version: "2" }],
      }),
    );
    await settle();
    assert.equal(fetch.calls.length, 2);
    assert.deepEqual(fetch.calls[1].query.get("ids")?.split(","), ["sess_a"]);
    assert.equal(first.current.get("sess_a")?.title, "Renamed");
    assert.equal(second.current.get("sess_a")?.title, "Renamed");
  } finally {
    await view.unmount();
    fetch.restore();
  }
});

test("a failed batch names nothing and is read again when the session changes", async () => {
  let failing = true;
  const fetch = mockJsonFetch((method, url) => {
    if (url.pathname !== "/api/agent-sessions/links") return undefined;
    if (failing)
      return new Response("{}", {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    return {
      links: {
        sess_retry: { id: "sess_retry", workspaceId: "ws_1", title: "Retried" },
      },
      missing: [],
    };
  });
  const seen = {};
  const view = await mount(createElement(Names, { ids: ["sess_retry"], seen }));
  try {
    await settle();
    assert.equal(seen.current.get("sess_retry"), undefined);
    failing = false;
    await act(async () =>
      emit("agent_session_completed", {
        id: "sess_retry",
        workspaceId: "ws_1",
      }),
    );
    await settle();
    assert.equal(seen.current.get("sess_retry")?.title, "Retried");
    assert.equal(fetch.calls.length, 2);
  } finally {
    await view.unmount();
    fetch.restore();
  }
});
