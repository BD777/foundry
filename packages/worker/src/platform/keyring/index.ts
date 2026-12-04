import { darwinPlatformKeyring } from "./darwin.js";
import { linuxPlatformKeyring } from "./linux.js";
import type { PlatformKeyring } from "./types.js";
import { windowsPlatformKeyring } from "./win32.js";

export {
  defaultKeyringMessages,
  type KeyringSandboxAccess,
  type KeyringStatus,
  type PlatformKeyring,
} from "./types.js";

const keyrings: Partial<Record<NodeJS.Platform, PlatformKeyring>> = {
  darwin: darwinPlatformKeyring,
  linux: linuxPlatformKeyring,
  win32: windowsPlatformKeyring,
};

export function getPlatformKeyring(
  platform: NodeJS.Platform = process.platform,
): PlatformKeyring {
  return keyrings[platform] ?? linuxPlatformKeyring;
}

export const currentPlatformKeyring: PlatformKeyring = getPlatformKeyring();
