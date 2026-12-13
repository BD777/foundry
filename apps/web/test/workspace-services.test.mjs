import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

import { setupDom } from "./harness/dom.mjs";
const { window, createRoot } = await setupDom({
  url: "https://foundry.example/",
  stubEventSource: true,
  extraKeys: [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLFormElement",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "SubmitEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "NodeFilter",
    "DOMRect",
  ],
});

const { liveStore } = await import("../src/live/use-live.ts");
const { WorkspaceServices } =
  await import("../src/components/workspace/workspace-services.tsx");
const answer = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
// Process inventory tests keep the independent Web endpoint inventory empty.
function mockProcessInventory(fetchProcess) {
  globalThis.fetch = (url, ...args) =>
    String(url).endsWith("/service-tunnels")
      ? Promise.resolve(
          answer({
            items: [],
            targets: [],
            canManage: false,
            configured: false,
          }),
        )
      : fetchProcess(url, ...args);
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
async function mounted(workspaceId = "ws_a") {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (id, canControl = true) =>
    act(async () =>
      root.render(
        createElement(WorkspaceServices, { workspaceId: id, canControl }),
      ),
    );
  await render(workspaceId);
  return {
    container,
    render,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
      liveStore.clear();
    },
  };
}
test("refresh is busy, then recovers from a failed inventory without leaving an error", async () => {
  mockProcessInventory(async () =>
    answer({ error: "temporary unavailable" }, 503),
  );
  const view = await mounted();
  assert.match(view.container.textContent, /temporary unavailable/);
  const pending = deferred();
  mockProcessInventory(() => pending.promise);
  const refresh = [...view.container.querySelectorAll("button")].find(
    (b) => b.textContent === "Refresh",
  );
  await act(async () => refresh.click());
  assert.equal(refresh.disabled, true);
  assert.equal(refresh.getAttribute("aria-busy"), "true");
  await act(async () => pending.resolve(answer([])));
  assert.equal(refresh.disabled, false);
  assert.equal(view.container.querySelector('[role="alert"]'), null);
  assert.match(view.container.textContent, /No persistent services/);
  await view.close();
});
test("late inventory replies from an old workspace never replace the new workspace", async () => {
  const pending = deferred();
  mockProcessInventory((url) =>
    String(url).includes("ws_a")
      ? pending.promise
      : Promise.resolve(answer([])),
  );
  const view = await mounted();
  await view.render("ws_b", false);
  await act(async () =>
    pending.resolve(answer({ error: "stale failure" }, 503)),
  );
  assert.doesNotMatch(view.container.textContent, /stale failure/);
  assert.match(view.container.textContent, /No persistent services/);
  assert.match(view.container.textContent, /Read-only access/);
  assert.equal(view.container.querySelector('[role="alert"]'), null);
  await view.close();
});
/** Holds the 3 s poll timers of the live store so a test fires them by hand. */
function capturePolls() {
  const original = globalThis.setTimeout;
  const polls = [];
  globalThis.setTimeout = (callback, ms, ...rest) => {
    if (ms > 2000 && ms <= 3000) {
      polls.push(callback);
      return polls.length;
    }
    return original(callback, ms, ...rest);
  };
  return {
    polls,
    restore: () => {
      globalThis.setTimeout = original;
    },
  };
}
test("successful background refresh clears a load failure", async () => {
  const held = capturePolls();
  try {
    mockProcessInventory(async () =>
      answer({ error: "offline inventory" }, 503),
    );
    const view = await mounted();
    assert.match(view.container.textContent, /offline inventory/);
    assert.equal(held.polls.length, 1, "the inventory is polled every 3 s");
    mockProcessInventory(async () => answer([]));
    await act(async () => held.polls.at(-1)());
    assert.equal(view.container.querySelector('[role="alert"]'), null);
    assert.match(view.container.textContent, /No persistent services/);
    await view.close();
  } finally {
    held.restore();
  }
});

test("the first read shows as a refresh under way; refreshes while one runs queue one follow-up", async () => {
  const first = deferred();
  const second = deferred();
  const reads = [];
  mockProcessInventory(() => {
    reads.push(1);
    if (reads.length === 1) return first.promise;
    if (reads.length === 2) return second.promise;
    return Promise.resolve(answer([]));
  });
  const view = await mounted();
  const button = () =>
    [...view.container.querySelectorAll("button")].find((b) =>
      /^Refresh(ing…)?$/.test(b.textContent),
    );
  assert.equal(button().textContent, "Refreshing…");
  assert.equal(button().disabled, true, "busy while the first read runs");
  await act(async () => first.resolve(answer([])));
  assert.equal(button().textContent, "Refresh");
  assert.equal(button().disabled, false);
  await act(async () => {
    button().click();
    button().click();
  });
  assert.equal(reads.length, 2, "one read in flight");
  assert.equal(button().disabled, true);
  await act(async () => second.resolve(answer([])));
  assert.equal(reads.length, 3, "one follow-up for the refreshes");
  assert.match(view.container.textContent, /No persistent services/);
  assert.equal(button().disabled, false);
  await view.close();
});
test("a removal the device confirmed leaves the list; a pending one stays", async () => {
  const work = (id, revision, confirmedRevision) => ({
    id,
    sessionId: "sess_x",
    threadId: "sess_x",
    workspaceId: "ws_a",
    deviceId: "dev_a",
    kind: "process",
    source: "foundry",
    title: `Service ${id}`,
    management: "managed",
    desiredState: "removed",
    revision,
    allowedActions: ["remove"],
    spec: { argv: ["python3", "x.py"] },
    observation: { status: "stopped", confirmedRevision },
  });
  mockProcessInventory(async () =>
    answer([work("done", 19, 19), work("pending", 27, 26)]),
  );
  const view = await mounted();
  assert.doesNotMatch(view.container.textContent, /Service done/);
  assert.match(view.container.textContent, /Service pending/);
  await view.close();
});
