import { copyFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, release } from "node:os";
import { win32 } from "node:path";
import { findOnPath, isExecutableFile } from "../executable-path.js";
import {
  signalChildGroup,
  spawnProcessGroup,
} from "../process/process-group.js";
import { windowsEnv } from "../windows.js";
import type {
  HostOsDescriptor,
  PlatformHost,
  RemoveTreeOptions,
} from "./types.js";

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  if (ms > 0) Atomics.wait(sleepBuffer, 0, 0, ms);
}

const transientWindowsRmCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Windows holds directory/file handles briefly after a child process exits
 * (e.g. an execution host shutting down). Retry with bounded backoff so tree
 * cleanup never flakes on transient handle teardown.
 */
function removeWindowsTree(
  path: string,
  options: RemoveTreeOptions = {},
): void {
  const maxAttempts = options.maxAttempts ?? 20;
  const baseDelayMs = options.baseDelayMs ?? 150;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !transientWindowsRmCodes.has(code)) throw error;
      lastError = error;
      if (attempt + 1 < maxAttempts) {
        sleepMs(Math.min(1000, baseDelayMs * (attempt + 1)));
      }
    }
  }
  if (lastError) throw lastError;
}

function windowsOsDescriptor(): HostOsDescriptor {
  const ver = release();
  return { os: "Windows", ...(ver ? { osVersion: ver } : {}) };
}

export const windowsPlatformHost: PlatformHost = {
  platform: "win32",
  capabilities: {
    caseInsensitiveEnv: true,
    caseInsensitivePaths: true,
    hasNativeSandbox: false,
    supportsManagedCliInstall: true,
    supportsManagedSkillTools: false,
    dirLinkKind: "junction",
    ipcKind: "named_pipe",
    hidesChildWindow: true,
    pathDelimiter: ";",
  },

  getEnv(env, name) {
    return windowsEnv(env, name);
  },

  userHome(env = process.env, fallback = homedir()) {
    return windowsEnv(env, "USERPROFILE")?.trim() || fallback;
  },

  resolveExecutable(command, env = process.env, isFile) {
    return findOnPath(command, env, "win32", isFile);
  },

  isExecutable(path) {
    return isExecutableFile(path, "win32");
  },

  createLink(target, linkPath, kind) {
    if (kind === "dir") {
      symlinkSync(target, linkPath, "junction");
      return;
    }
    try {
      symlinkSync(target, linkPath, "file");
    } catch (error) {
      // Standard Windows accounts lack SeCreateSymbolicLinkPrivilege for file symlinks.
      if ((error as NodeJS.ErrnoException)?.code === "EPERM") {
        copyFileSync(target, linkPath);
        return;
      }
      throw error;
    }
  },

  sameLinkTarget(current, target) {
    if (current === undefined) return false;
    return (
      win32.toNamespacedPath(current).toLowerCase() ===
      win32.toNamespacedPath(target).toLowerCase()
    );
  },

  removeTree: removeWindowsTree,
  spawnProcessGroup,
  signalProcessTree: signalChildGroup,
  // Windows managed browser sessions are tracked directly via Job Objects in
  // windows-browser-leases.ts rather than scanning process environments.
  listMarkedProcesses: () => [],
  // Which folder a Windows process works in is not told without native
  // calls: callers treat the answer as unknown.
  listCommandProcesses() {
    return undefined;
  },

  osDescriptor: windowsOsDescriptor,
};
