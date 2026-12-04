import { defaultKeyringMessages, type PlatformKeyring } from "./types.js";

/**
 * Windows uses the signed-in user's native Credential Manager / DPAPI directly;
 * Foundry never intercepts or modifies Windows credentials.
 */
export const windowsPlatformKeyring: PlatformKeyring = {
  platform: "win32",
  inspect: () => undefined,
  statusMessage: (status) => defaultKeyringMessages[status],
  installIfMissing: async () => ({
    ok: true,
    log: "Windows Credential Manager is built into the operating system.",
  }),
  prepareIsolatedHome: () => {},
  prepareSandboxAccess: () => ({
    env: {},
    protectedReadRoots: [],
    connectSockets: [],
  }),
};
