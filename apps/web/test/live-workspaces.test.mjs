import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const {
  externalConnectionSetup,
  growOutput,
  migrationPollMs,
  serviceTunnels,
  setupPollMs,
  upkeepActive,
  workspaceMigration,
  workspaceServices,
  workspaceUpkeep,
} = await import("../src/live/resources/workspaces.ts");

test("services and tunnels are polled while shown at today's rates, never by the stream", () => {
  assert.equal(workspaceServices.fallback.pollMs, 3_000);
  assert.equal(serviceTunnels.fallback.pollMs, 5_000);
  assert.equal(workspaceServices.fallback.whileStreamDown, false);
  assert.equal(workspaceServices.fallback.pollWhenHidden, undefined);
});

test("a move is read every 2 s while active, also in a hidden tab, and stops once it ended", () => {
  const poll = workspaceMigration.fallback.pollMs;
  assert.equal(migrationPollMs, 2_000);
  assert.equal(poll(undefined), 2_000);
  assert.equal(poll({ state: "copying" }), 2_000);
  for (const state of ["complete", "canceled", "failed"])
    assert.equal(poll({ state }), undefined);
  assert.equal(workspaceMigration.fallback.pollWhenHidden, true);
});

test("a move keeps the newer of two readings", async () => {
  const held = {
    id: "m1",
    updatedAt: "2026-01-02T00:00:00Z",
    state: "copying",
  };
  const older = {
    id: "m1",
    updatedAt: "2026-01-01T00:00:00Z",
    state: "copying",
  };
  // The read is the api's; the merge is exercised through the same rule.
  const { newerMigration } =
    await import("../src/lib/workspace-migration-state.ts");
  assert.equal(newerMigration(held, older), false);
  assert.equal(newerMigration(held, { ...held, state: "verifying" }), true);
  assert.equal(newerMigration(held, { ...older, id: "m2" }), true);
});

test("setup reads quickly until the connection is ready and no run works, then slowly", () => {
  const reading = (stage, run) => ({ detail: { offer: { stage }, run } });
  assert.equal(setupPollMs(undefined), 2_000);
  assert.equal(setupPollMs(reading("in_progress")), 2_000);
  assert.equal(setupPollMs(reading("ready", { state: "running" })), 2_000);
  assert.equal(setupPollMs(reading("ready")), 10_000);
  assert.equal(setupPollMs(reading("ready", { state: "succeeded" })), 10_000);
  assert.equal(externalConnectionSetup.fallback.pollWhenHidden, true);
});

test("run output grows with each read that continues it and restarts for another run", () => {
  const run = (runId, offset, output, nextOffset, truncated) => ({
    runId,
    offset,
    output,
    nextOffset,
    truncated,
  });
  const first = growOutput(undefined, run("r1", 0, "a", 1));
  assert.deepEqual(first, {
    runId: "r1",
    text: "a",
    after: 1,
    truncated: false,
  });
  const second = growOutput(first, run("r1", 1, "bc", 3, true));
  assert.deepEqual(second, {
    runId: "r1",
    text: "abc",
    after: 3,
    truncated: true,
  });
  assert.equal(
    growOutput(second, run("r1", 0, "x", 1)),
    second,
    "a gap is ignored",
  );
  assert.deepEqual(growOutput(second, run("r2", 0, "z", 1)), {
    runId: "r2",
    text: "z",
    after: 1,
    truncated: false,
  });
});

test("upkeep is polled every 10 s only while a review is at work or a change is applying", () => {
  const upkeep = (jobs, patches = []) => ({
    jobs: jobs.map((status) => ({ status })),
    patches: patches.map((status) => ({ status })),
  });
  assert.equal(workspaceUpkeep.fallback.pollMs, 10_000);
  assert.equal(workspaceUpkeep.fallback.while(undefined), false);
  assert.equal(upkeepActive(upkeep(["review", "complete"])), false);
  for (const status of ["pending", "waiting", "starting", "running"])
    assert.equal(upkeepActive(upkeep([status])), true);
  assert.equal(upkeepActive(upkeep(["review"], ["applying"])), true);
});
