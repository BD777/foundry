import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseArgs, trim } from "./lib/runner-trim.mjs";

const MIB = 1024 * 1024;
const NOW = Date.UTC(2026, 11, 8, 12);
const hash = (n) => n.toString(16).padStart(64, "0");

function runnerRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), "runner-trim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, ".cache", "go-build", "ab"), { recursive: true });
  return root;
}

/** One cache entry of 1 MiB last used `ageMin` minutes before NOW. */
function entry(root, n, ageMin, suffix = "a") {
  const file = path.join(
    root,
    ".cache",
    "go-build",
    "ab",
    `${hash(n)}-${suffix}`,
  );
  writeFileSync(file, Buffer.alloc(MIB));
  const when = new Date(NOW - ageMin * 60_000);
  utimesSync(file, when, when);
  return file;
}

/** A running job's slot that began `startedMinAgo` minutes before NOW. */
function liveSlot(root, job, startedMinAgo) {
  const dir = path.join(root, ".slots", "1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "pid"), `${process.pid}\n`);
  const jobFile = path.join(dir, "job");
  writeFileSync(jobFile, `${job}\n`);
  const when = new Date(NOW - startedMinAgo * 60_000);
  utimesSync(jobFile, when, when);
}

const options = (root, extra = {}) => ({
  ...parseArgs(["--root", root, "--max-gib", "0.003", "--low-free-gib", "0"]),
  ...extra,
});

test("under the cap nothing is evicted", (t) => {
  const root = runnerRoot(t);
  const files = [1, 2, 3].map((n) => entry(root, n, n * 10));
  const summary = trim(options(root), NOW);
  assert.equal(summary.removed, 0);
  assert.ok(files.every(existsSync));
});

test("over the cap the least recently used entries go first", (t) => {
  const root = runnerRoot(t);
  const files = [1, 2, 3, 4, 5].map((n) => entry(root, n, n * 10)); // 1 is newest
  const summary = trim(options(root), NOW); // cap ≈ 3.07 MiB
  assert.equal(summary.removed, 2);
  assert.deepEqual(files.map(existsSync), [true, true, true, false, false]);
  assert.equal(summary.cacheBytesAfter, 3 * MIB);
});

test("Go's own files and foreign names are never touched", (t) => {
  const root = runnerRoot(t);
  const cache = path.join(root, ".cache", "go-build");
  const readme = path.join(cache, "README");
  const trimStamp = path.join(cache, "trim.txt");
  const stray = path.join(cache, "ab", "not-an-entry");
  for (const file of [readme, trimStamp, stray]) {
    writeFileSync(file, Buffer.alloc(MIB));
    utimesSync(file, new Date(0), new Date(0));
  }
  entry(root, 1, 5);
  trim(options(root, { maxGib: 0 }), NOW);
  assert.ok([readme, trimStamp, stray].every(existsSync));
});

test("a short disk evicts beyond the cap down to what is needed", (t) => {
  const root = runnerRoot(t);
  const files = [1, 2, 3].map((n) => entry(root, n, n * 10));
  const summary = trim(options(root, { maxGib: 100, lowFreeGib: 1e9 }), NOW);
  assert.deepEqual(files.map(existsSync), [false, false, false]);
  assert.equal(summary.cacheBytesAfter, 0);
});

test("while another job is live, entries it may still read stay; its own slot does not count", (t) => {
  const root = runnerRoot(t);
  const old = entry(root, 1, 300);
  const beforeItStarted = entry(root, 2, 90); // older than start (10 min ago) - 1 h - 5 min
  const recent = entry(root, 3, 30);
  liveSlot(root, "jobs/other", 10);
  const kept = trim(
    options(root, { maxGib: 0, liveFloorMin: 120, ownJob: "jobs/mine" }),
    NOW,
  );
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(beforeItStarted), false);
  assert.equal(existsSync(recent), true);
  assert.equal(kept.keptByLiveFloor, 1);

  const alone = trim(
    options(root, { maxGib: 0, liveFloorMin: 120, ownJob: "jobs/other" }),
    NOW,
  );
  assert.equal(existsSync(recent), false);
  assert.equal(alone.keptByLiveFloor, 0);
});

test("the kept window never exceeds --live-floor-min", (t) => {
  const root = runnerRoot(t);
  const recent = entry(root, 1, 30);
  const older = entry(root, 2, 50);
  liveSlot(root, "jobs/other", 600); // running for 10 h: the cap applies
  trim(
    options(root, { maxGib: 0, liveFloorMin: 40, ownJob: "jobs/mine" }),
    NOW,
  );
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(older), false);
});

test("a dead slot owner does not protect entries", (t) => {
  const root = runnerRoot(t);
  const recent = entry(root, 1, 5);
  const dir = path.join(root, ".slots", "1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "pid"), "2147483646\n");
  writeFileSync(path.join(dir, "job"), "jobs/gone\n");
  trim(options(root, { maxGib: 0 }), NOW);
  assert.equal(existsSync(recent), false);
});

test("dry run reports without deleting; a running trim is not doubled", (t) => {
  const root = runnerRoot(t);
  const file = entry(root, 1, 5);
  const dry = trim(options(root, { maxGib: 0, dryRun: true }), NOW);
  assert.equal(dry.removed, 1);
  assert.equal(existsSync(file), true);

  mkdirSync(path.join(root, "cache", ".trim-lock"), { recursive: true });
  const lockTime = new Date(Date.now() - 1000);
  utimesSync(path.join(root, "cache", ".trim-lock"), lockTime, lockTime);
  assert.deepEqual(trim(options(root, { maxGib: 0 })), {
    skipped: "another trim is running",
  });
  assert.equal(existsSync(file), true);
});

test("a missing cache is not an error", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "runner-trim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(trim(options(root), NOW).entries, 0);
});
