import { randomUUID } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, win32 } from "node:path";
import {
  writeFileAtomic,
  writePrivateJSONAtomic,
} from "../platform/storage.js";
import { errorMessage } from "../platform/utils.js";

const activeFile = "active.json";
const launcher = "foundry-launch.cjs";
export const windowsServiceConfig = "foundry-service.json";
const runtimeDirectoryPattern = /^[0-9][a-z0-9.+-]*$/i;

export interface WindowsRuntime {
  current: string;
  previous?: string;
}

export function readWindowsRuntime(root: string): WindowsRuntime | undefined {
  try {
    const state = JSON.parse(
      readFileSync(join(root, activeFile), "utf8"),
    ) as WindowsRuntime;
    if (
      typeof state.current === "string" &&
      runtimeDirectoryPattern.test(state.current) &&
      (state.previous === undefined ||
        (typeof state.previous === "string" &&
          runtimeDirectoryPattern.test(state.previous)))
    )
      return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  throw new Error("Invalid Foundry Windows runtime record");
}

/** Finalize a prepared runtime before publishing its name to all launchers. */
export function activateWindowsRuntime(
  root: string,
  staging: string,
  version: string,
): WindowsRuntime {
  if (!runtimeDirectoryPattern.test(version))
    throw new Error("Invalid Foundry Worker version directory");
  const current = `${version}+${randomUUID()}`;
  renameSync(staging, join(root, current));
  const previous = readWindowsRuntime(root)?.current;
  const state = { current, previous };
  writePrivateJSONAtomic(join(root, activeFile), state);
  return state;
}

/** Restore the retained build if the failed activation is still current. */
export function rollbackWindowsRuntime(root: string, failed: string): boolean {
  const state = readWindowsRuntime(root);
  if (state?.current !== failed || !state.previous) return false;
  writePrivateJSONAtomic(join(root, activeFile), {
    current: state.previous,
    previous: state.current,
  });
  return true;
}

const windowsPruneFs = {
  readState: readWindowsRuntime,
  readdirSync,
  realpath: realpathSync.native,
  rmSync,
};

/** Reclaim old builds after the updated Worker and its execution host are ready. */
export function pruneWindowsRuntimes(
  root: string,
  readyRuntime: string,
  readPins: () => string[],
  fs = windowsPruneFs,
  log = console.error,
): void {
  try {
    const canonical = (path: string): string => {
      try {
        return win32.normalize(fs.realpath(path)).toLowerCase();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return win32.resolve(path).toLowerCase();
      }
    };
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const pins = readPins().map(canonical);
    // Another activation may have changed the launcher while we waited.
    const active = fs.readState(root);
    if (active?.current !== readyRuntime) return;
    const current = active.current.toLowerCase();
    const previous = active.previous?.toLowerCase();
    for (const entry of entries) {
      if (!entry.isDirectory() || !runtimeDirectoryPattern.test(entry.name))
        continue;
      const name = entry.name.toLowerCase();
      if (name === current || name === previous) continue;
      const folder = win32.join(root, entry.name);
      try {
        const prefix = canonical(folder) + win32.sep;
        if (pins.some((path) => path.startsWith(prefix))) continue;
        fs.rmSync(folder, { recursive: true, force: true });
      } catch (error) {
        log(
          `Skipping Windows Worker runtime ${folder}: ${errorMessage(error)}`,
        );
      }
    }
  } catch (error) {
    log(
      `Could not prune Windows Worker runtimes in ${root}: ${errorMessage(error)}`,
    );
  }
}

const stamp = "rem Foundry command written by install and update.";

export function windowsCommandShim(role: "worker" | "foundry"): string {
  // The script is ASCII. cmd expands %~dp0 to the launcher's real directory,
  // including spaces or non-ASCII characters, under any console code page.
  return [
    "@echo off",
    stamp,
    "setlocal DisableDelayedExpansion",
    "set NoDefaultCurrentDirectoryInExePath=1",
    `node.exe "%~dp0${launcher}" ${role} %*`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");
}

export function isWindowsCommandShim(contents: string): boolean {
  return contents.startsWith(`@echo off\r\n${stamp}\r\n`);
}

/** Standalone bootstrap shared by the two console shims and the sign-in task. */
export function writeWindowsLauncher(bin: string, packageName: string): void {
  writeFileAtomic(
    join(bin, launcher),
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.dirname(__dirname);
const [role, ...args] = process.argv.slice(2);
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

let stdout, stderr;
try {
  const service = role === "service";
  const env = { ...process.env };
  let cli;
  if (service) {
    const config = json(path.join(__dirname, ${JSON.stringify(windowsServiceConfig)}));
    stdout = fs.openSync(config.logs.out, "a");
    stderr = fs.openSync(config.logs.err, "a");
    // Node's spawn uses the first of case-insensitive duplicate keys on Windows.
    for (const [name, value] of Object.entries(config.env)) {
      for (const key of Object.keys(env))
        if (key.toUpperCase() === name.toUpperCase()) delete env[key];
      env[name] = value;
    }
    cli = config.cli;
    args.push(...config.args);
  }
  for (const key of Object.keys(env))
    if (key.toUpperCase() === "FOUNDRY_STATE_ROOT") delete env[key];
  env.FOUNDRY_STATE_ROOT = root;
  if (!cli) {
    const runtime = json(path.join(root, "runtime", ${JSON.stringify(activeFile)}));
    if (typeof runtime.current !== "string" || !${runtimeDirectoryPattern}.test(runtime.current))
      throw new Error("Invalid Foundry Windows runtime record");
    cli = path.join(root, "runtime", runtime.current, "node_modules",
      ${JSON.stringify(packageName)}, "dist", role === "foundry" ? "foundry-cli.js" : "cli.js");
  }
  const run = (argv) => spawnSync(process.execPath, [cli, ...argv], {
    env,
    windowsHide: service,
    cwd: service ? root : undefined,
    stdio: service ? ["ignore", stdout, stderr] : "inherit",
  });
  const status = role === "worker" && args[0] === "doctor" ? run(["status"]) : undefined;
  const result = run(args);
  if (result.error || status?.error) throw result.error ?? status.error;
  process.exitCode = (result.status ?? 1) || (status ? status.status ?? 1 : 0);
} catch (error) {
  const message = "Foundry launcher: " + error.message;
  if (stderr === undefined) console.error(message);
  else fs.writeSync(stderr, message + "\\n");
  process.exitCode = 1;
} finally {
  if (stdout !== undefined) fs.closeSync(stdout);
  if (stderr !== undefined) fs.closeSync(stderr);
}
`,
  );
}

export function writeWindowsCommand(
  path: string,
  packageName: string,
  role: "worker" | "foundry",
): string {
  writeWindowsLauncher(dirname(path), packageName);
  writeFileAtomic(path, windowsCommandShim(role));
  return path;
}

export const windowsLauncherFile = launcher;
