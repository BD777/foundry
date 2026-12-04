import type { NativeCli } from "@bd777/foundry-protocol";
import {
  currentPlatformKeyring,
  defaultKeyringMessages,
} from "../../platform/keyring/index.js";

/** Read-only OS keyring check delegated to the L0 PlatformKeyring adapter. */
export function antigravityKeyring(): NativeCli["keyring"] {
  return currentPlatformKeyring.inspect();
}

export const antigravityKeyringMessage = defaultKeyringMessages;

/** Install the platform keyring packages after an explicit runtime install request. */
export async function installAntigravityKeyring(): Promise<{
  ok: boolean;
  log: string;
}> {
  return currentPlatformKeyring.installIfMissing();
}
