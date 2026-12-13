import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { createRoot } = await setupDom({ url: "https://foundry.example/" });
Object.defineProperty(globalThis, "BroadcastChannel", {
  configurable: true,
  value: undefined,
});
globalThis.EventSource = class {
  readyState = 0;
  addEventListener() {}
  close() {}
};
const {
  defineLiveResource,
  liveStore,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} = await import("../src/live/index.ts");
afterEach(() => liveStore.clear());

const reads = [];
const named = defineLiveResource({
  name: "named-for-hooks",
  scope: "account",
  key: ({ id }) => id,
  read: async ({ id }) => {
    reads.push(id);
    return { id, seen: false };
  },
});

test("an action's mutation and refresh act on the entry they were made for, after the view moved on", async () => {
  // The callbacks of the first render, as an action started then holds them.
  let first;
  function Holder({ id }) {
    const mark = useLiveMutation(named, { id });
    const refresh = useLiveRefresh(named, { id });
    first ??= { mark, refresh };
    useLive(named, { id });
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Holder, { id: "a" })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  // The person moved to b; a's entry stays held a while.
  await act(async () => root.render(createElement(Holder, { id: "b" })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(reads, ["a", "b"]);
  // a's answer lands now.
  first.mark((current) => current && { ...current, seen: true });
  assert.equal(liveStore.snapshot(named, { id: "a" }).data.seen, true);
  assert.equal(liveStore.snapshot(named, { id: "b" }).data.seen, false);
  await act(async () => first.refresh());
  assert.deepEqual(reads.slice(2), [], "a's entry is held by no view");
  await act(async () => root.unmount());
});
