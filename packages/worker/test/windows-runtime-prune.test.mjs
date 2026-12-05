import assert from "node:assert/strict";
import { win32 } from "node:path";
import { test } from "node:test";
import { pruneWindowsRuntimes } from "../dist/install/windows-runtime.js";

const root = String.raw`C:\Users\Test User\.foundry\runtime`;

test("Windows pruning keeps active and pinned builds and continues after deletion errors", () => {
  const directories = [
    "3.0.0+CURRENT",
    "2.0.0+PREVIOUS",
    "1.0.0+Pinned",
    "1.0.0+Pinned-suffix",
    "1.0.0+Busy",
    "1.0.0+Denied",
    "1.0.0+Failed",
    ".staging-123-456",
    "node_modules",
  ];
  const attempts = [];
  const logs = [];
  const failures = new Map([
    ["1.0.0+Busy", "EBUSY"],
    ["1.0.0+Denied", "EACCES"],
  ]);
  const fs = {
    readState: () => ({ current: "3.0.0+current", previous: "2.0.0+previous" }),
    readdirSync: () => [
      ...directories.map((name) => ({ name, isDirectory: () => true })),
      { name: "0.1.0+file", isDirectory: () => false },
    ],
    realpath: (path) => path,
    rmSync: (folder, options) => {
      assert.deepEqual(options, { recursive: true, force: true });
      const name = win32.basename(folder);
      attempts.push(name);
      const code = failures.get(name);
      if (code) throw Object.assign(new Error(code), { code });
    },
  };
  pruneWindowsRuntimes(
    root,
    "3.0.0+current",
    () => [
      "c:/USERS/TEST USER/.FOUNDRY/RUNTIME/1.0.0+PINNED/node_modules/host.js",
    ],
    fs,
    (line) => logs.push(line),
  );
  assert.deepEqual(attempts, [
    "1.0.0+Pinned-suffix",
    "1.0.0+Busy",
    "1.0.0+Denied",
    "1.0.0+Failed",
  ]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /1\.0\.0\+Busy: EBUSY/);
  assert.match(logs[1], /1\.0\.0\+Denied: EACCES/);
});

test("Windows pruning skips cleanup if another runtime is now active", () => {
  const removed = [];
  pruneWindowsRuntimes(root, "3.0.0+ready", () => [], {
    readState: () => ({ current: "4.0.0+new", previous: "3.0.0+ready" }),
    readdirSync: () => [{ name: "1.0.0+old", isDirectory: () => true }],
    realpath: (path) => path,
    rmSync: (folder) => removed.push(folder),
  });
  assert.deepEqual(removed, []);
});
