import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";
const { window } = await setupDom({
  url: "https://fixture.example/",
  language: null,
});
Object.defineProperty(globalThis, "BroadcastChannel", {
  configurable: true,
  value: undefined,
});
// Never opened: a first open counts as a resync and reads every entry
// again, which these tests do not exercise. Messages arrive regardless.
globalThis.EventSource = class {
  readyState = 1;
  constructor() {}
  addEventListener() {}
  close() {}
};
const { createRoot } = await import("react-dom/client");
const { useSessionWork } =
  await import("../src/features/chat/context/use-session-work.ts");
const { mixedSidebarInventory } =
  await import("./fixtures/timer-sidebar-data.ts");

// A closed window's page reads as hidden: it closes after every test.
after(() => window.happyDOM.close());

// What a test leaves held in the live store is dropped: the next test reads
// anew, and no held entry keeps the process alive.
afterEach(async () => (await import("../src/live/index.ts")).liveStore.clear());

test("sidebar controller cannot post bulk/hidden controls and retries a visible timer with the same key", async () => {
  let items = mixedSidebarInventory();
  const beforeService = structuredClone(items.find((x) => x.id === "service"));
  const posts = [];
  let fail = true;
  const reply = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/operations")) {
      posts.push(JSON.parse(init.body));
      return fail
        ? reply({ error: "Response lost" }, 503)
        : reply({ id: "op", state: "pending" });
    }
    return reply({ items, operations: [], coverage: {}, barrier: false });
  };
  let controller;
  function Probe() {
    controller = useSessionWork("fixture-session");
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Probe)));
    const timer = controller.list.items.find((x) => x.id === "timer-active");
    const service = controller.list.items.find((x) => x.id === "service");
    const nativeAgent = controller.list.items.find(
      (x) => x.id === "agent-native",
    );
    await act(async () => {
      await controller.control("stop_all");
      await controller.control("stop_all", timer);
      await controller.control("pause_all", timer);
      await controller.control("stop", service);
      await controller.control("stop", nativeAgent);
    });
    assert.equal(posts.length, 0);
    await act(async () => controller.control("pause", timer));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].id, "timer-active");
    assert.equal(posts[0].action, "pause");
    assert.equal(posts[0].expectedRevision, 1);
    assert.equal(controller.controlTargetId, "timer-active");
    assert.match(controller.controlError, /Response lost/);
    fail = false;
    await act(async () => controller.retryControl());
    assert.deepEqual(posts[1], posts[0]);
    assert.deepEqual(
      items.find((x) => x.id === "service"),
      beforeService,
    );

    fail = true;
    await act(async () => controller.control("stop", timer));
    const count = posts.length;
    items = items.map((x) =>
      x.id === "timer-active" ? { ...x, kind: "process" } : x,
    );
    await act(async () => controller.refresh());
    await act(async () => controller.retryControl());
    assert.equal(
      posts.length,
      count,
      "a retry must not act on a now-hidden record",
    );
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    await act(async () => root.unmount());
  }
});

test("a database_busy read shows retrying, retries once after a pause, then shows the inventory", async () => {
  const items = mixedSidebarInventory();
  let reads = 0;
  let busyReads = 1;
  globalThis.fetch = async () => {
    reads++;
    if (busyReads-- > 0)
      return new Response(
        JSON.stringify({
          code: "database_busy",
          error: "The database is busy; retry in a moment.",
        }),
        {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "2" },
        },
      );
    return new Response(
      JSON.stringify({ items, operations: [], coverage: {}, barrier: false }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  let controller;
  function Probe() {
    controller = useSessionWork("busy-session");
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Probe)));
    // The first read answers busy.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(controller.retrying, true);
    assert.equal(controller.error, undefined);
    assert.equal(controller.list, undefined);
    await act(() => new Promise((resolve) => setTimeout(resolve, 2300)));
    assert.equal(reads, 2, "one retry, polls wait for it");
    assert.equal(controller.retrying, false);
    assert.equal(controller.error, undefined);
    assert.equal(controller.list.items.length, items.length);

    // Still busy on the retry: the failure is reported, not hidden.
    busyReads = 2;
    await act(async () => {
      await controller.refresh();
    });
    assert.equal(controller.retrying, false);
    assert.match(controller.error, /database is busy/);
    assert.equal(controller.list.items.length, items.length);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the panel reads its own view only when shown, and does not poll", async () => {
  const items = mixedSidebarInventory();
  const paths = [];
  globalThis.fetch = async (url) => {
    paths.push(String(url));
    return new Response(
      JSON.stringify({ items, operations: [], coverage: {}, barrier: false }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  let visibility = "hidden";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  function Probe() {
    useSessionWork("hidden-session");
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(() => new Promise((resolve) => setTimeout(resolve, 3300)));
    assert.equal(paths.length, 0, "nothing is read while the tab is hidden");
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    assert.equal(paths.length, 1, "one read when the tab is shown");
    assert.match(
      paths[0],
      /\/api\/agent-sessions\/hidden-session\/work\?view=panel$/,
    );
    // The panel follows the server's announcements: no poll.
    await act(() => new Promise((resolve) => setTimeout(resolve, 3300)));
    assert.equal(paths.length, 1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
