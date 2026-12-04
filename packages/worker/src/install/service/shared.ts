import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  foundryStackSuffix,
  foundryStatePath,
} from "../../platform/state-root.js";

export const daemonLogDir = foundryStatePath("logs");

// Every service name and path carries the stack, so installing one stack's
// service never replaces or watches another's.
export function serviceLabel(): string {
  return `dev.foundry${foundryStackSuffix()}.worker`;
}

export function watchdogLabel(): string {
  return `${serviceLabel()}-watchdog`;
}

export function systemdUnitName(): string {
  return `foundry-worker${foundryStackSuffix()}.service`;
}

export function serviceLogPaths(): { err: string; out: string } {
  return {
    err: resolve(daemonLogDir, "daemon.err.log"),
    out: resolve(daemonLogDir, "daemon.out.log"),
  };
}

export function bestEffort(
  command: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): boolean {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeoutMs,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    console.error(
      `Warning: ${command} ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`,
    );
  }
  return result.status === 0;
}
