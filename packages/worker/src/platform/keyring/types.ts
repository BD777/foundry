export type KeyringStatus = "missing" | "locked" | "unavailable" | undefined;

export interface KeyringSandboxAccess {
  readonly env: Record<string, string>;
  readonly protectedReadRoots: string[];
  readonly connectSockets: string[];
}

/**
 * Passive L0 OS keyring adapter (`darwin` / `linux` / `win32`).
 *
 * Strictly read-only / diagnostic / sandbox-passthrough: never reads, wraps,
 * or intercepts native credentials stored by Claude, Codex, or Antigravity.
 */
export interface PlatformKeyring {
  readonly platform: NodeJS.Platform;
  inspect(): KeyringStatus;
  statusMessage(status: Exclude<KeyringStatus, undefined>): string;
  installIfMissing(): Promise<{ ok: boolean; log: string }>;
  prepareIsolatedHome(isolatedHome: string, realHome?: string): void;
  prepareSandboxAccess(
    sandboxHome: string,
    realHome?: string,
  ): KeyringSandboxAccess;
}

export const defaultKeyringMessages: Record<
  Exclude<KeyringStatus, undefined>,
  string
> = {
  missing:
    "Install the Linux keyring from the Antigravity subscription row on this device.",
  locked:
    "Unlock the default Linux keyring as the Worker’s user, then check again.",
  unavailable:
    "Antigravity cannot reach Linux Secret Service on the Worker's session D-Bus. Check the device’s user bus and keyring service.",
};
