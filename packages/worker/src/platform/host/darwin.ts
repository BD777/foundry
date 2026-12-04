import { spawnSync } from "node:child_process";
import { createPosixPlatformHost } from "./posix.js";
import type {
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
  osDescriptor: darwinOsDescriptor,
});
