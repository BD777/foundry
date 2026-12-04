import { darwinServiceManager } from "./darwin.js";
import { linuxServiceManager } from "./linux.js";
import type { PlatformServiceManager } from "./types.js";
import { windowsServiceManager } from "./win32.js";

export type {
  PlatformServiceManager,
  ServiceHost,
  ServiceInstallRequest,
} from "./types.js";

const managers: Partial<Record<NodeJS.Platform, PlatformServiceManager>> = {
  darwin: darwinServiceManager,
  linux: linuxServiceManager,
  win32: windowsServiceManager,
};

export function getServiceManager(
  platform: NodeJS.Platform = process.platform,
): PlatformServiceManager | undefined {
  return managers[platform];
}
