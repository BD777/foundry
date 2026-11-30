import { spawnSync } from "node:child_process";
import type { ProcessIdentity } from "./agent-processes.js";
import { windowsPowerShell } from "./windows-job.js";

/** undefined = no process, null = cannot inspect it. */
export function probeWindowsProcess(
  pid: number,
  run: typeof spawnSync = spawnSync,
): ProcessIdentity | undefined | null {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return undefined;
  try {
    const [command, args] = windowsPowerShell(`
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
      if (!$p) { exit 3 }
      if (!$p.CommandLine -or !$p.CreationDate) { exit 2 }
      @{
        startTime = $p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString()
        command = $p.CommandLine
      } | ConvertTo-Json -Compress
    `);
    const result = run(command, args, {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status === 3) return undefined;
    if (result.status !== 0) return null;
    const identity = JSON.parse(String(result.stdout)) as ProcessIdentity;
    return typeof identity.startTime === "string" &&
      typeof identity.command === "string" &&
      identity.command
      ? identity
      : null;
  } catch {
    return null;
  }
}
