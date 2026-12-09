// Temp-directory cleanup for tests that ran child processes or a browser.
//
// Windows keeps a directory open while any process still has it as its
// working directory or holds a file in it, and answers EBUSY (also EPERM and
// ENOTEMPTY) to its removal for as long as that lasts: a child that has not
// finished exiting, a browser still writing its profile. Removal therefore
// retries until the handles are released.
//
// A directory still held after the deadline is a leak when a process the test
// started (a descendant of the test process) is still running, or a process's
// command line names the directory: the test fails with those processes. It
// is only reported, not failed, when no such process exists (the holder is
// unknown, or an outside program such as Defender or the search indexer
// scanning the new files), because the runner is discarded.
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const transientCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);

/** Programs that scan or index files on their own: never the test's leak. */
const externalProcessNames = new Set([
  "msmpeng.exe",
  "mpcmdrun.exe",
  "nissrv.exe",
  "searchindexer.exe",
  "searchprotocolhost.exe",
  "searchfilterhost.exe",
  "wmiprvse.exe",
  "system",
]);

/** Marks the command the helper itself runs to list processes. */
const listingMarker = "Win32_Process";

const normalize = (path) => win32.normalize(path).toLowerCase();

/**
 * Sorts the running processes ({ pid, parentPid, name, commandLine }) by how
 * they relate to `directory`: `ours` are descendants of `testPid` and any
 * process whose command line names the directory; `external` are the
 * known scanners. The helper's own listing command is left out.
 */
export function classifyHolders(processes, { directory, testPid }) {
  const candidates = processes.filter(
    (entry) => !entry.commandLine?.includes(listingMarker),
  );
  const children = new Map();
  for (const entry of candidates) {
    const siblings = children.get(entry.parentPid) ?? [];
    siblings.push(entry);
    children.set(entry.parentPid, siblings);
  }
  const descendants = new Set();
  const queue = [testPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (descendants.has(child.pid)) continue;
      descendants.add(child.pid);
      queue.push(child.pid);
    }
  }
  const named = normalize(directory);
  const ours = candidates.filter(
    (entry) =>
      entry.pid !== testPid &&
      (descendants.has(entry.pid) ||
        win32
          .normalize(entry.commandLine ?? "")
          .toLowerCase()
          .includes(named)),
  );
  const oursPids = new Set(ours.map((entry) => entry.pid));
  const external = candidates.filter(
    (entry) =>
      !oursPids.has(entry.pid) &&
      externalProcessNames.has(entry.name?.toLowerCase()),
  );
  return { external, ours };
}

const describe = (entry) =>
  `  ${entry.pid} ${entry.name ?? "?"} (parent ${entry.parentPid}) ${entry.commandLine ?? ""}`.trimEnd();

export function holdersReport(path, code, timeoutMs, { external, ours }) {
  const lines = [
    `temp cleanup: ${path} is still held after ${timeoutMs} ms (${code}).`,
  ];
  if (ours.length > 0)
    lines.push(
      "Processes the test started that are still running, or that name the directory:",
      ...ours.map(describe),
    );
  if (external.length > 0)
    lines.push("Outside programs that scan files:", ...external.map(describe));
  if (ours.length === 0 && external.length === 0)
    lines.push(
      "No process that names the directory or descends from the test was found.",
    );
  return lines.join("\n");
}

/** The running processes, through PowerShell (Windows). */
export function listProcesses() {
  try {
    const stdout = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance ${listingMarker} | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress`,
      ],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30_000,
        windowsHide: true,
      },
    );
    const parsed = JSON.parse(stdout);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
      commandLine: entry.CommandLine ?? undefined,
      name: entry.Name,
      parentPid: entry.ParentProcessId,
      pid: entry.ProcessId,
    }));
  } catch {
    return [];
  }
}

export async function removeTreeWhenReleased(
  path,
  {
    intervalMs = 250,
    listProcesses: list = listProcesses,
    platform = process.platform,
    remove = rm,
    report = (message) => console.warn(message),
    sleep = delay,
    testPid = process.pid,
    timeoutMs = 30_000,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await remove(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!transientCodes.has(error?.code)) throw error;
      if (Date.now() < deadline) {
        await sleep(intervalMs);
        continue;
      }
      if (platform !== "win32") throw error;
      const holders = classifyHolders(list(), { directory: path, testPid });
      const message = holdersReport(path, error.code, timeoutMs, holders);
      if (holders.ours.length > 0) throw new Error(message, { cause: error });
      report(`${message}\nLeft behind; not a leak of this test.`);
      return;
    }
  }
}
