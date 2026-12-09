import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyHolders, removeTreeWhenReleased } from "./tree-cleanup.mjs";

const busy = (code = "EBUSY") =>
  Object.assign(new Error(`${code}: resource busy or locked`), { code });

test("removes a real tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "tree-cleanup-"));
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, "a", "b", "f"), "x");
  await removeTreeWhenReleased(root);
  assert.equal(existsSync(root), false);
  // Already gone is fine.
  await removeTreeWhenReleased(root);
});

test("retries while the directory is held, then removes it", async () => {
  let calls = 0;
  const sleeps = [];
  await removeTreeWhenReleased("p", {
    remove: async () => {
      calls += 1;
      if (calls <= 3) throw busy(["EBUSY", "EPERM", "ENOTEMPTY"][calls - 1]);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [250, 250, 250]);
});

const dir = "D:\\a\\_temp\\agy-subagent-AbC123";
const proc = (pid, parentPid, name, commandLine) => ({
  commandLine,
  name,
  parentPid,
  pid,
});
const held = {
  platform: "win32",
  remove: async () => {
    throw busy();
  },
  sleep: async () => {},
  testPid: 100,
  timeoutMs: 0,
};

test("a descendant of the test still running when the directory stays held fails the cleanup with it", async () => {
  const reports = [];
  await assert.rejects(
    removeTreeWhenReleased(dir, {
      ...held,
      report: (message) => reports.push(message),
      listProcesses: () => [
        proc(100, 4, "node.exe", "node --test antigravity-subagents.test.mjs"),
        proc(200, 100, "cmd.exe", "cmd /c agy.cmd"),
        proc(300, 200, "node.exe", "node fake-antigravity-acp.mjs"),
        proc(900, 4, "MsMpEng.exe", undefined),
      ],
    }),
    (error) => {
      assert.match(
        error.message,
        /agy-subagent-AbC123 is still held after 0 ms \(EBUSY\)/,
      );
      assert.match(error.message, /300 node\.exe \(parent 200\)/);
      assert.match(error.message, /200 cmd\.exe/);
      assert.match(
        error.message,
        /Outside programs that scan files:\n\s+900 MsMpEng\.exe/,
      );
      assert.equal(error.cause.code, "EBUSY");
      return true;
    },
  );
  assert.deepEqual(reports, []);
});

test("a process whose command line names the directory fails it too, however it was started", async () => {
  await assert.rejects(
    removeTreeWhenReleased(dir, {
      ...held,
      listProcesses: () => [
        proc(100, 4, "node.exe", "node --test x"),
        proc(
          500,
          77,
          "chrome.exe",
          `chrome --user-data-dir=${dir.replaceAll("\\", "/")}/chromium-1`,
        ),
      ],
    }),
    /500 chrome\.exe/,
  );
});

test("an outside scanner, or no holder found, is reported as a warning and does not fail", async () => {
  for (const processes of [
    [proc(100, 4, "node.exe", "node --test x"), proc(900, 4, "MsMpEng.exe")],
    [
      proc(100, 4, "node.exe", "node --test x"),
      proc(
        901,
        4,
        "SearchIndexer.exe",
        "C:\\Windows\\system32\\SearchIndexer.exe /Embedding",
      ),
    ],
    [proc(100, 4, "node.exe", "node --test x")],
    [],
  ]) {
    const reports = [];
    await removeTreeWhenReleased(dir, {
      ...held,
      listProcesses: () => processes,
      report: (message) => reports.push(message),
    });
    assert.equal(reports.length, 1);
    assert.match(reports[0], /still held after 0 ms \(EBUSY\)/);
    assert.match(reports[0], /Left behind; not a leak of this test\./);
  }
});

test("classification leaves out the helper's own listing command and the test process itself", () => {
  const { ours, external } = classifyHolders(
    [
      proc(100, 4, "node.exe", `node ${dir}`),
      proc(
        210,
        100,
        "powershell.exe",
        "powershell Get-CimInstance Win32_Process | ...",
      ),
      proc(220, 100, "conhost.exe", "conhost"),
      proc(901, 4, "SearchProtocolHost.exe"),
    ],
    { directory: dir, testPid: 100 },
  );
  assert.deepEqual(
    ours.map((entry) => entry.pid),
    [220],
  );
  assert.deepEqual(
    external.map((entry) => entry.pid),
    [901],
  );
});

test("elsewhere a directory held past the deadline still fails, and other errors do at once", async () => {
  await assert.rejects(
    removeTreeWhenReleased("p", {
      platform: "linux",
      remove: async () => {
        throw busy();
      },
      sleep: async () => {},
      timeoutMs: 0,
    }),
    /EBUSY/,
  );
  let calls = 0;
  await assert.rejects(
    removeTreeWhenReleased("p", {
      remove: async () => {
        calls += 1;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
      sleep: async () => {},
    }),
    /EIO/,
  );
  assert.equal(calls, 1);
});
