import { rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { findOnPath, isExecutableFile } from "../executable-path.js";
import {
  signalChildGroup,
  spawnProcessGroup,
} from "../process/process-group.js";
import type {
  HostCommandProcess,
  HostOsDescriptor,
  HostProcessEntry,
  PlatformCapabilities,
  PlatformHost,
  RemoveTreeOptions,
} from "./types.js";

const posixCapabilitiesBase: Omit<
  PlatformCapabilities,
  "caseInsensitivePaths"
> = {
  caseInsensitiveEnv: false,
  hasNativeSandbox: true,
  supportsManagedCliInstall: true,
  supportsManagedSkillTools: true,
  dirLinkKind: "dir",
  ipcKind: "unix",
  hidesChildWindow: false,
  pathDelimiter: ":",
};

export function createPosixPlatformHost(options: {
  platform: "darwin" | "linux";
  caseInsensitivePaths: boolean;
  listMarkedProcesses: (marker: string, scratch?: string) => HostProcessEntry[];
  listCommandProcesses: (command: string) => HostCommandProcess[] | undefined;
  osDescriptor: () => HostOsDescriptor;
}): PlatformHost {
  const { platform } = options;
  return {
    platform,
    capabilities: {
      ...posixCapabilitiesBase,
      caseInsensitivePaths: options.caseInsensitivePaths,
    },

    getEnv(env, name) {
      return env[name];
    },

    userHome(env = process.env, fallback = homedir()) {
      return env.HOME?.trim() || fallback;
    },

    resolveExecutable(command, env = process.env, isFile) {
      return findOnPath(command, env, platform, isFile);
    },

    isExecutable(path) {
      return isExecutableFile(path, platform);
    },

    createLink(target, linkPath, kind) {
      symlinkSync(target, linkPath, kind);
    },

    sameLinkTarget(current, target) {
      return current === target;
    },

    removeTree(path: string, removeOptions: RemoveTreeOptions = {}) {
      rmSync(path, {
        recursive: true,
        force: true,
        maxRetries: removeOptions.maxAttempts ?? 3,
        retryDelay: removeOptions.baseDelayMs ?? 100,
      });
    },

    spawnProcessGroup,
    signalProcessTree: signalChildGroup,
    listMarkedProcesses: options.listMarkedProcesses,
    listCommandProcesses: options.listCommandProcesses,
    osDescriptor: options.osDescriptor,
  };
}
