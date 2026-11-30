import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../platform/storage.js";
import type { DeviceResource } from "./detector.js";

const directoryName = "windows-browser-leases";
const generationName = /^active-[0-9a-f-]{36}$/;
const leaseName = /^([0-9]+)-[0-9a-f-]{36}-([a-z0-9-]+)\.lease$/;

// Chromium-based launchers whose UserDataDir policy locations are known.
export const windowsBrowserPolicyKeys = {
  "google-chrome": [String.raw`Google\Chrome`],
  "microsoft-edge": [String.raw`Microsoft\Edge`],
  "playwright-chromium": [String.raw`Google\Chrome for Testing`, "Chromium"],
} as const;
type WindowsBrowser = keyof typeof windowsBrowserPolicyKeys;

function isManagedBrowser(name: string): name is WindowsBrowser {
  return Object.hasOwn(windowsBrowserPolicyKeys, name);
}

export interface WindowsBrowserLaunch {
  browser: WindowsBrowser;
  executable: string;
  scratch: string;
  generation: string;
}

export function windowsBrowserLeaseRoot(scratch: string): string {
  return join(scratch, directoryName);
}

// cmd.exe expands percent signs even in quotes. Disable delayed expansion
// too, so paths with spaces, percent signs, !, and & stay literal.
export function windowsBrowserLauncherSource(
  launch: WindowsBrowserLaunch,
  node = process.execPath,
  entry = fileURLToPath(
    new URL("./windows-browser-launch.js", import.meta.url),
  ),
): string {
  const quoted = (value: string) => `"${value.replaceAll("%", "%%")}"`;
  const config = Buffer.from(JSON.stringify(launch)).toString("base64url");
  return [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    `${quoted(node)} ${quoted(entry)} ${config} %*`,
    "",
  ].join("\r\n");
}

export function writeWindowsBrowserLaunchers(
  scratch: string,
  bin: string,
  browsers: DeviceResource[],
): Record<string, string> {
  const root = windowsBrowserLeaseRoot(scratch);
  const generation = join(root, `active-${randomUUID()}`);
  const launchers: Record<string, string> = {};
  for (const browser of browsers) {
    const executable = browser.attributes?.path;
    const name = /^browser:([a-z0-9-]+)$/.exec(browser.id)?.[1];
    if (
      !name ||
      !isManagedBrowser(name) ||
      !executable ||
      !win32.isAbsolute(executable) ||
      win32.extname(executable).toLowerCase() !== ".exe"
    )
      continue;
    const launcher = join(bin, `${name}.cmd`);
    // Publish the marker before exposing any launcher. Every ambient
    // environment built for the input is revoked together at input end.
    if (Object.keys(launchers).length === 0) {
      mkdirSync(root, { recursive: true });
      writeFileSync(generation, "", { flag: "wx" });
    }
    writeFileAtomic(
      launcher,
      windowsBrowserLauncherSource({
        browser: name,
        executable,
        scratch,
        generation,
      }),
      { mode: 0o644, createParent: false, hardenParent: false, fsync: false },
    );
    launchers[browser.id] = launcher;
  }
  return launchers;
}

function entries(root: string): string[] {
  try {
    return readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function outstandingLeases(root: string): string[] {
  return entries(root).filter((file) => {
    const match = leaseName.exec(file);
    if (!match) return false;
    try {
      // Liveness only. No signal is ever sent to a PID from a lease file.
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        rmSync(join(root, file), { force: true });
        return false;
      }
    }
    return true;
  });
}

export async function reclaimWindowsBrowserLeases(
  scratch: string,
): Promise<string[]> {
  const root = windowsBrowserLeaseRoot(scratch);
  // Registration precedes the launcher's check of its generation. Once
  // revoked, a late registration cannot start a browser.
  for (const file of entries(root)) {
    if (generationName.test(file)) rmSync(join(root, file), { force: true });
  }
  let pending = outstandingLeases(root);
  const closed = pending.map((file) => leaseName.exec(file)![2]!);
  const deadline = Date.now() + 10_000;
  while (pending.length > 0) {
    if (Date.now() >= deadline)
      throw new Error(
        "Windows browser job did not finish before the cleanup deadline",
      );
    await delay(100);
    pending = outstandingLeases(root);
  }
  return closed;
}
