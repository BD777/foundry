import { spawnSync } from "node:child_process";
import { createPosixPlatformHost } from "./posix.js";
import type {
  HostCommandProcess,
  HostOsDescriptor,
  HostProcessEntry,
  PlatformHost,
} from "./types.js";

function darwinMarkedProcesses(
  marker: string,
  scratch?: string,
): HostProcessEntry[] {
  const list = (args: string[]) =>
    spawnSync("/bin/ps", args, { encoding: "utf8", timeout: 5000 }).stdout ??
    "";
  const entries = new Map<
    number,
    { pid: number; ppid: number; executable: string; marked: boolean }
  >();
  for (const line of list(["-A", "-o", "pid=,ppid=,comm="]).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match || Number(match[1]) === process.pid) continue;
    entries.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      executable: match[3]!.trim(),
      marked: false,
    });
  }
  // With -E, ps appends each process's environment to its arguments.
  for (const line of list(["-A", "-E", "-ww", "-o", "pid=,command="]).split(
    "\n",
  )) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    const entry = match && entries.get(Number(match[1]));
    if (!entry) continue;
    const words = match[2]!;
    entry.marked =
      words.split(" ").includes(marker) ||
      Boolean(scratch && words.includes(scratch));
  }
  return [...entries.values()];
}

/**
 * The processes of command: their folders from lsof, their arguments from
 * ps (split on spaces, so an argument with a space in it is split too).
 */
function darwinCommandProcesses(
  command: string,
): HostCommandProcess[] | undefined {
  const run = (program: string, args: string[]) => {
    const result = spawnSync(program, args, {
      encoding: "utf8",
      timeout: 5000,
    });
    // lsof answers 1 when nothing matches.
    if (result.error || (result.status !== 0 && result.status !== 1))
      return undefined;
    return result.stdout ?? "";
  };
  const folders = run("lsof", ["-a", "-c", command, "-d", "cwd", "-Fpn"]);
  const listing = run("ps", ["-axo", "pid=,comm=,args="]);
  if (folders === undefined || listing === undefined) return undefined;
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of folders.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
  }
  const found: HostCommandProcess[] = [];
  for (const line of listing.split("\n")) {
    const [pidText, comm, ...args] = line.trim().split(/\s+/);
    const name = (comm ?? "").split("/").pop() ?? "";
    if (name !== command && !name.startsWith(`${command}-`)) continue;
    const id = Number(pidText);
    const cwd = cwds.get(id);
    cwds.delete(id);
    found.push({ pid: id, args, ...(cwd ? { cwd } : {}) });
  }
  // A process lsof saw that ps did not list (it started meanwhile).
  for (const [id, cwd] of cwds) found.push({ pid: id, cwd, args: [] });
  return found;
}

function darwinOsDescriptor(): HostOsDescriptor {
  const version = spawnSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
    timeout: 5000,
  }).stdout?.trim();
  return { os: "macOS", ...(version ? { osVersion: version } : {}) };
}

export const darwinPlatformHost: PlatformHost = createPosixPlatformHost({
  platform: "darwin",
  caseInsensitivePaths: true,
  listMarkedProcesses: darwinMarkedProcesses,
  listCommandProcesses: darwinCommandProcesses,
  osDescriptor: darwinOsDescriptor,
});
