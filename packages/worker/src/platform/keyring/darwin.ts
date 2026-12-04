import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical } from "../paths.js";
import { defaultKeyringMessages, type PlatformKeyring } from "./types.js";

function ensureSymlink(
  target: string,
  linkPath: string,
  type: "dir" | "file",
): void {
  if (!existsSync(target)) return;
  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink() && readlinkSync(linkPath) === target) return;
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  try {
    symlinkSync(target, linkPath, type);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * On macOS, Security.framework resolves the user's login keychain and search
 * list relative to $HOME/Library/Keychains and
 * $HOME/Library/Preferences/com.apple.security.plist. When a native CLI runs
 * with an isolated HOME, expose those two paths via symlinks so macOS uses
 * the user's real login keychain without prompting that no keychain exists.
 */
function prepareMacOSKeychainHome(
  isolatedHome: string,
  realHome: string = homedir(),
): void {
  if (!realHome || realHome === isolatedHome) return;
  const libraryDir = join(isolatedHome, "Library");
  const prefsDir = join(libraryDir, "Preferences");
  mkdirSync(prefsDir, { recursive: true, mode: 0o700 });
  ensureSymlink(
    join(realHome, "Library", "Keychains"),
    join(libraryDir, "Keychains"),
    "dir",
  );
  ensureSymlink(
    join(realHome, "Library", "Preferences", "com.apple.security.plist"),
    join(prefsDir, "com.apple.security.plist"),
    "file",
  );
}

export const darwinPlatformKeyring: PlatformKeyring = {
  platform: "darwin",
  inspect: () => undefined,
  statusMessage: (status) => defaultKeyringMessages[status],
  installIfMissing: async () => ({
    ok: true,
    log: "macOS Keychain is built into the operating system.",
  }),
  prepareIsolatedHome: prepareMacOSKeychainHome,
  prepareSandboxAccess(sandboxHome, realHome = homedir()) {
    prepareMacOSKeychainHome(sandboxHome, realHome);
    const protectedReadRoots: string[] = [];
    for (const candidate of [
      join(realHome, "Library", "Keychains"),
      join(realHome, "Library", "Preferences", "com.apple.security.plist"),
    ]) {
      if (existsSync(candidate)) protectedReadRoots.push(canonical(candidate));
    }
    return { env: {}, protectedReadRoots, connectSockets: [] };
  },
};
