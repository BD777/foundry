import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const { recoverStaleChunk, reloadForStaleChunk } =
  await import("../src/app/stale-chunk.ts");

function environment({ running = "b1", holdsWork = false, stored } = {}) {
  const store = new Map(
    stored ? [["foundry.reloadedForStaleChunk", stored]] : [],
  );
  const state = { reloads: 0, store };
  return {
    state,
    env: {
      running,
      holdsWork: () => holdsWork,
      storage: {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => store.set(key, value),
      },
      reload: () => {
        state.reloads += 1;
      },
    },
  };
}

test("a stale chunk reloads the tab once per build", () => {
  const { env, state } = environment();
  assert.equal(reloadForStaleChunk(env), true);
  assert.equal(state.reloads, 1);
  // The reload got the same stale page: no loop.
  assert.equal(reloadForStaleChunk(env), false);
  assert.equal(state.reloads, 1);
});

test("a tab holding typed text or run by the dev server does not reload by itself", () => {
  const typed = environment({ holdsWork: true });
  assert.equal(reloadForStaleChunk(typed.env), false);
  const dev = environment({ running: "" });
  assert.equal(reloadForStaleChunk(dev.env), false);
  assert.equal(typed.state.reloads + dev.state.reloads, 0);
});

test("a failed import reloads for a stale chunk and reaches the error boundary otherwise", async () => {
  const stale = environment();
  const settled = Symbol("settled");
  const outcome = await Promise.race([
    recoverStaleChunk(
      new TypeError(
        "Failed to fetch dynamically imported module: /assets/x.js",
      ),
      stale.env,
    ).then(
      () => settled,
      () => settled,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
  ]);
  assert.equal(outcome, "pending");
  assert.equal(stale.state.reloads, 1);

  const ordinary = environment();
  const failure = new Error("Cannot read properties of undefined");
  await assert.rejects(recoverStaleChunk(failure, ordinary.env), failure);
  assert.equal(ordinary.state.reloads, 0);

  // Reloaded already for this build: the boundary shows the failure.
  const again = environment({ stored: "b1" });
  const staleAgain = new TypeError("error loading dynamically imported module");
  await assert.rejects(recoverStaleChunk(staleAgain, again.env), staleAgain);
});
