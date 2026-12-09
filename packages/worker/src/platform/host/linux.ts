import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createPosixPlatformHost } from "./posix.js";
import type {
  HostCommandProcess,
  HostOsDescriptor,
  HostProcessEntry,
  PlatformHost,
} from "./types.js";

function linuxMarkedProcesses(
  marker: string,
  scratch?: string,
): HostProcessEntry[] {
  const entries: HostProcessEntry[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return entries;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name may contain spaces; ppid follows its closing paren.
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const executable = readlinkSync(`/proc/${pid}/exe`).replace(
        / \(deleted\)$/,
        "",
      );
      let marked = false;
      try {
        const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split(
          "\0",
        );
        // TMPDIR inherited by processes that dropped the session's id.
        marked =
          environment.includes(marker) ||
          Boolean(
            scratch && environment.some((entry) => entry.includes(scratch)),
          );
      } catch {
        marked = false;
      }
      if (!marked && scratch) {
        marked = readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(scratch);
        if (!marked) {
          for (const fd of readdirSync(`/proc/${pid}/fd`)) {
            try {
              if (readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith(scratch)) {
                marked = true;
                break;
              }
            } catch {
              // Closed meanwhile.
            }
          }
        }
      }
      entries.push({ pid, ppid, executable, marked });
    } catch {
      // Gone, or not ours.
    }
  }
  return entries;
}

function linuxCommandProcesses(command: string): HostCommandProcess[] {
  const found: HostCommandProcess[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return found;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid)) continue;
    try {
      const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      if (comm !== command && !comm.startsWith(`${command}-`)) continue;
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\0")
        .filter(Boolean);
      let cwd: string | undefined;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        cwd = undefined;
      }
      found.push({ pid, args, ...(cwd ? { cwd } : {}) });
    } catch {
      // Gone, or not ours.
    }
  }
  return found;
}

function linuxOsDescriptor(): HostOsDescriptor {
  try {
    const fields = Object.fromEntries(
      readFileSync("/etc/os-release", "utf8")
        .split("\n")
        .map((line) => /^([A-Z_]+)=("?)(.*)\2$/.exec(line))
        .filter((match) => match !== null)
        .map((match) => [match[1], match[3]]),
    );
    return {
      os: fields.NAME || "Linux",
      ...(fields.VERSION ? { osVersion: fields.VERSION } : {}),
    };
  } catch {
    return { os: "Linux" };
  }
}

export const linuxPlatformHost: PlatformHost = createPosixPlatformHost({
  platform: "linux",
  caseInsensitivePaths: false,
  listMarkedProcesses: linuxMarkedProcesses,
  listCommandProcesses: linuxCommandProcesses,
  osDescriptor: linuxOsDescriptor,
});
