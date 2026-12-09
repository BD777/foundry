import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeBackend } from "@bd777/foundry-protocol";
import {
  createComputeProvider,
  ProviderRegistry,
  ResourceOperations,
} from "../dist/resources/index.js";
import {
  BackgroundDeleter,
  backgroundDeletesRunning,
  removeTree,
} from "../dist/platform/background-delete.js";
import { traceOp } from "../dist/platform/slow-ops.js";
import { KeyedSerialQueue } from "../dist/platform/serial-queue.js";
import { DaemonDispatch } from "../dist/daemon/dispatch.js";
import { execBounded } from "../dist/resources/exec.js";

const node = (code) => [process.execPath, "-e", code];

/** A folder of folders of files: count files in all. */
function tree(path, count) {
  for (let i = 0; i < count; i++) {
    const dir = join(path, `d${i % 20}`, `e${i % 7}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${i}`), "x");
  }
}

/** A gate a background delete waits at between its chunks. */
function gate() {
  let open;
  const opened = new Promise((done) => (open = done));
  let reached;
  const waiting = new Promise((done) => (reached = done));
  return {
    open,
    waiting,
    wait: () => (reached(), opened),
  };
}

function compute({ deleter } = {}) {
  const root = mkdtempSync(join(tmpdir(), "slow-ops-"));
  const provider = createComputeProvider({
    root: join(root, "compute"),
    settings: () => ({ allowRemoteCommands: true }),
    env: () => process.env,
    ...(deleter ? { deleter: deleter(join(root, "compute", ".trash")) } : {}),
  });
  const operations = new ResourceOperations({
    providers: new ProviderRegistry([provider]),
    notify: async () => undefined,
  });
  const operate = async (op, args = {}, lease = "lease_1") => {
    const result = await operations.operate({
      resourceId: "res_c",
      key: "compute",
      type: "compute",
      backend: computeBackend,
      leaseId: lease,
      generation: 1,
      shared: true,
      actions: [{ op, args }],
      deadlineMs: 60_000,
    });
    const outcome = result.results[0] ?? {
      ok: false,
      errorCode: result.errorCode,
      error: result.error,
    };
    return {
      ...outcome,
      value: outcome.text ? JSON.parse(outcome.text) : undefined,
    };
  };
  return { root, scratch: join(root, "compute"), operate, operations };
}

test("a large cleanup answers while its delete still runs, and does not hold other ops", async () => {
  const held = gate();
  let deleter;
  const lines = [];
  const { scratch, operate, operations } = compute({
    deleter: (trash) =>
      (deleter = new BackgroundDeleter({
        trash,
        concurrency: 1,
        betweenChunks: held.wait,
        log: (line) => lines.push(line),
      })),
  });
  const job = join(scratch, "foundry-remote", "jobs", "job_1");
  tree(join(job, "repo"), 2000);
  writeFileSync(join(scratch, "foundry-remote", "keep"), "k");

  const cleaned = await operate("cleanup", {
    scratch: "foundry-remote",
    path: "jobs/job_1",
  });
  assert.equal(cleaned.ok, true, cleaned.error);
  assert.equal(cleaned.value.removed, "scratch foundry-remote: jobs/job_1");
  // Gone from its place at once, as the operation promises.
  assert.equal(existsSync(job), false);
  // The delete is still running: held at its first chunk, in the trash.
  const trash = join(scratch, ".trash");
  assert.equal(readdirSync(trash).length, 1);
  await held.waiting;
  assert.equal(backgroundDeletesRunning(), 1);

  // Ops on the same lease and on another lease answer meanwhile.
  const read = await operate("get_file", {
    scratch: "foundry-remote",
    path: "keep",
  });
  assert.equal(read.ok, true, read.error);
  const ran = await operate(
    "run",
    { scratch: "foundry-remote", argv: node("console.log('ran')") },
    "lease_2",
  );
  assert.equal(ran.ok, true, ran.error);
  assert.equal(ran.value.stdout.trim(), "ran");
  assert.equal(backgroundDeletesRunning(), 1);

  held.open();
  await deleter.idle();
  assert.deepEqual(readdirSync(trash), []);
  assert.equal(backgroundDeletesRunning(), 0);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /Deleted scratch foundry-remote: jobs\/job_1 in the background: \d+ entries/,
  );
  await operations.closeAll();
});

test("cleanup of a whole scratch folder leaves no trace in the folder's place", async () => {
  const { scratch, operate, operations } = compute();
  tree(join(scratch, "foundry-remote", "jobs", "a"), 50);
  const cleaned = await operate("cleanup", { scratch: "foundry-remote" });
  assert.equal(cleaned.ok, true, cleaned.error);
  assert.equal(existsSync(join(scratch, "foundry-remote")), false);
  assert.equal(
    (await operate("cleanup", { scratch: "foundry-remote" })).value.removed,
    null,
  );
  await operations.closeAll();
});

test("a trash a stopped worker left is deleted when the deleter resumes", async () => {
  const root = mkdtempSync(join(tmpdir(), "slow-ops-trash-"));
  const trash = join(root, ".trash");
  tree(join(trash, "left-1"), 30);
  writeFileSync(join(trash, "left-2"), "x");
  const lines = [];
  const deleter = new BackgroundDeleter({
    trash,
    log: (line) => lines.push(line),
  });
  await deleter.resume();
  assert.deepEqual(readdirSync(trash), []);
  assert.deepEqual(lines, []);
});

test(
  "removeTree removes read-only folders and does not follow links",
  { skip: process.platform === "win32" && "POSIX permissions" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "slow-ops-tree-"));
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "kept"), "k");
    const target = join(root, "target");
    tree(join(target, "mod"), 40);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(outside, join(target, "link"));
    chmodSync(join(target, "mod", "d1", "e1"), 0o555);
    chmodSync(join(target, "mod", "d1"), 0o555);
    const removed = await removeTree(target, { concurrency: 2 });
    assert.ok(removed > 40, String(removed));
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(join(outside, "kept")), true);
  },
);

function slowDispatch() {
  let clock = 1_000_000;
  const lines = [];
  const dispatch = new DaemonDispatch({
    thresholdMs: 10_000,
    now: () => clock,
    log: (line) => lines.push(line),
    ambient: () => [],
  });
  return {
    dispatch,
    lines,
    advance: (ms) => (clock += ms),
  };
}

test("a request op past the slow-op threshold logs one line; a faster one none", async () => {
  const { dispatch, lines, advance } = slowDispatch();
  dispatch.on("resource_operate", async (envelope) => {
    advance(envelope.payload.takes);
  });
  const request = (takes, id = "req_1") =>
    dispatch.dispatch(
      {
        type: "resource_operate",
        id,
        payload: {
          resourceId: "res_c",
          leaseId: "lease_9",
          takes,
          actions: [{ op: "cleanup" }],
        },
      },
      {},
    );
  await request(9_999);
  await request(10_000);
  assert.deepEqual(lines, []);
  await request(12_345);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /Slow worker op resource_operate\[cleanup\] resource=res_c lease=lease_9 took 12\.3s; waited on: nothing tracked/,
  );
  // Messages that are not requests (no id) are never timed.
  await dispatch.dispatch(
    { type: "resource_operate", payload: { takes: 60_000 } },
    {},
  );
  assert.equal(lines.length, 1);
});

test("a slow op names the queue it waited in, the op ahead, and a child process", async () => {
  const lines = [];
  const dispatch = new DaemonDispatch({
    thresholdMs: 100,
    log: (line) => lines.push(line),
    ambient: () => [],
  });
  const queue = new KeyedSerialQueue();
  let release;
  const first = new Promise((done) => (release = done));
  dispatch.on("hold", () =>
    queue.run("lease_a", () => first, "resource_operate[cleanup]"),
  );
  dispatch.on("behind", () =>
    queue.run(
      "lease_a",
      async () => {
        const result = await execBounded(
          process.execPath,
          ["-e", "setTimeout(() => {}, 300)"],
          { timeoutMs: 10_000 },
        );
        assert.equal(result.code, 0);
      },
      "resource_operate[get_file]",
    ),
  );
  dispatch.on("fast", () => undefined);
  const holding = dispatch.dispatch({ type: "hold", id: "r1" }, {});
  const behind = dispatch.dispatch(
    { type: "behind", id: "r2", payload: { leaseId: "lease_a" } },
    {},
  );
  await dispatch.dispatch({ type: "fast", id: "r3" }, {});
  await new Promise((done) => setTimeout(done, 300));
  release();
  await holding;
  await behind;
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(
    lines[0],
    /Slow worker op hold took \d+\.\ds; waited on: nothing/,
  );
  assert.match(
    lines[1],
    /Slow worker op behind lease=lease_a took \d+\.\ds; waited on: .*queued behind resource_operate\[cleanup\] \(lease_a\) (0\.[3-9]|[1-9]\d*\.\d)s/,
  );
  assert.match(lines[1], /child process node(\.exe)? (0\.[3-9]|[1-9]\d*\.\d)s/);
});

test("traceOp logs ambient facts such as background deletes", async () => {
  let clock = 0;
  const lines = [];
  await traceOp(
    "read_file",
    "session=sess_1",
    async () => {
      clock += 20_000;
    },
    {
      now: () => clock,
      log: (line) => lines.push(line),
      ambient: () => ["1 background delete running"],
    },
  );
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /read_file session=sess_1 took 20\.0s; waited on: .*; 1 background delete running$/,
  );
});
