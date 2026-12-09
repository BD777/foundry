import { platformFromOsLabel } from "@bd777/foundry-protocol";
import { darwinPlatformHost } from "./darwin.js";
import { linuxPlatformHost } from "./linux.js";
import type { PlatformHost } from "./types.js";
import { windowsPlatformHost } from "./win32.js";

export type {
  HostCommandProcess,
  HostOsDescriptor,
  HostProcessEntry,
  PlatformCapabilities,
  PlatformHost,
  RemoveTreeOptions,
} from "./types.js";

const hosts: Partial<Record<NodeJS.Platform, PlatformHost>> = {
  darwin: darwinPlatformHost,
  linux: linuxPlatformHost,
  win32: windowsPlatformHost,
};

/**
 * Returns the L0 host adapter for `platform` (defaulting to the current OS).
 * Unknown Unix-like platforms fall back to the Linux POSIX host.
 */
export function getPlatformHost(
  platform: NodeJS.Platform = process.platform,
): PlatformHost {
  return hosts[platform] ?? linuxPlatformHost;
}

export const currentPlatformHost: PlatformHost = getPlatformHost();

export const currentPlatformId = platformFromOsLabel(process.platform).id;
