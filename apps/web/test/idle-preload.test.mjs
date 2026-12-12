import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const { idlePreloadDelayMs, startIdlePreload } =
  await import("../src/app/idle-preload.ts");
const { pageViews } = await import("../src/app/lazy-pages.ts");

function page({ saveData = false } = {}) {
  const idle = [];
  const timers = [];
  const started = [];
  const settle = [];
  return {
    idle,
    timers,
    started,
    settle,
    environment: {
      views: pageViews,
      saveData,
      preload: (view) =>
        new Promise((resolve) => {
          started.push(view);
          settle.push(resolve);
        }),
      whenIdle: (task) => idle.push(task),
      later: (task, ms) => timers.push({ task, ms }),
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("every page loads once, idle, one at a time, after the delay", async () => {
  const p = page();
  const done = startIdlePreload(p.environment);
  assert.deepEqual(p.started, []);
  assert.equal(p.timers[0].ms, idlePreloadDelayMs);
  p.timers[0].task();
  for (let index = 0; index < pageViews.length; index += 1) {
    // Nothing starts until the browser is idle, and the next page waits for
    // the one before it.
    assert.equal(p.started.length, index);
    assert.equal(p.idle.length, index + 1);
    p.idle[index]();
    assert.equal(p.started.length, index + 1);
    await flush();
    assert.equal(p.started.length, index + 1);
    p.settle[index]();
    await flush();
  }
  await done;
  assert.deepEqual(p.started, pageViews);
  assert.equal(new Set(p.started).size, pageViews.length);
  assert.ok(pageViews.includes("chats") && pageViews.includes("assistant"));
});

test("a browser that asked to save data loads nothing ahead", async () => {
  const p = page({ saveData: true });
  await startIdlePreload(p.environment);
  assert.deepEqual(
    [p.timers.length, p.idle.length, p.started.length],
    [0, 0, 0],
  );
});
