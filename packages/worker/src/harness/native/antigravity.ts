import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical } from "../../platform/paths.js";
import { writePrivateJSONAtomic } from "../../platform/storage.js";
import { resolveProviderProxyEnv } from "../../platform/provider-proxy.js";
import {
  foundryStatePath,
  foundryToolsRoot,
} from "../../platform/state-root.js";

/** The official installer places its self-updating binary in this directory. */
export function antigravityBinDir(): string {
  return join(foundryToolsRoot(), "antigravity", "bin");
}

export function antigravityExecutable(): string {
  return (
    process.env.FOUNDRY_ANTIGRAVITY_BIN?.trim() ||
    join(antigravityBinDir(), "agy")
  );
}

export function antigravityHome(profileId = "antigravity_local"): string {
  const sandboxHome = process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim();
  if (sandboxHome) return sandboxHome;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(profileId))
    throw new Error("Invalid Antigravity profile ID.");
  return foundryStatePath("native-runtime", "antigravity", profileId);
}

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
 * $HOME/Library/Preferences/com.apple.security.plist. Because Foundry runs agy
 * with an isolated per-profile HOME, expose those two paths via symlinks so
 * macOS uses the user's real login keychain without repeatedly prompting that
 * no keychain exists for "antigravity".
 */
export function ensureMacOSKeychainAccess(
  profileHome: string,
  realHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "darwin") return;
  if (!realHome || realHome === profileHome) return;
  const libraryDir = join(profileHome, "Library");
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

/** One launch recipe for the terminal login, ACP operations and Chat. agy
 * interprets app-data-dir relative to gemini-dir, even for absolute values. */
export function antigravityInvocation(
  profileId: string,
  options: { geminiDir?: string; baseEnv?: NodeJS.ProcessEnv } = {},
) {
  const home = antigravityHome(profileId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim()) {
    ensureMacOSKeychainAccess(home);
  }
  const env: NodeJS.ProcessEnv = options.baseEnv ? { ...options.baseEnv } : {};
  if (options.baseEnv) {
    // Keep subscription auth isolated from ambient Gemini API keys or ADC.
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    delete env.AGY_ADC_AUTH;
    for (const key of [
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
      "SSH_AUTH_SOCK",
    ]) {
      if (!env[key] && process.env[key]) env[key] = process.env[key];
    }
  } else {
    for (const key of [
      "PATH",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TERM",
      "TMPDIR",
      "USER",
      "LOGNAME",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
      "SSH_AUTH_SOCK",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "SystemRoot",
      "TEMP",
      "TMP",
    ])
      if (process.env[key]) env[key] = process.env[key];
  }
  env.HOME = home;
  return {
    command: antigravityExecutable(),
    args: [
      "acp",
      "--gemini-dir",
      options.geminiDir ?? join(home, ".gemini"),
      "--app-data-dir",
      "antigravity-cli",
    ],
    env,
  };
}

/** Same recipe as antigravityInvocation, plus this profile's configured outbound proxy. */
export async function antigravityInvocationWithProxy(
  profileId: string,
  options: { geminiDir?: string; baseEnv?: NodeJS.ProcessEnv } = {},
) {
  const invocation = antigravityInvocation(profileId, options);
  // Inside a sandboxed child, ~/.foundry is masked and the host already
  // resolved and injected the provider proxy environment before launching.
  if (!process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim()) {
    const proxyEnv = await resolveProviderProxyEnv(profileId);
    if (Object.keys(proxyEnv).length > 0) {
      Object.assign(invocation.env, proxyEnv);
    }
  }
  return invocation;
}

function linuxSessionDbusSocket(): string | undefined {
  const match = /(?:^|;)unix:path=([^,;]+)/.exec(
    process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
  );
  if (match?.[1] && existsSync(match[1])) return match[1];
  const uid = process.getuid?.();
  if (uid !== undefined) {
    const fallback = `/run/user/${uid}/bus`;
    if (existsSync(fallback)) return fallback;
  }
  return undefined;
}

/**
 * Host-side preparation before launching an Antigravity session inside a
 * Foundry sandbox (read-only Assistant Item conversations, channels,
 * verifiers). Validates login, resolves per-provider proxy on the host,
 * prepares a writable per-session home inside scratch, and exposes only the
 * OS keyring path/socket needed by agy.
 */
export async function prepareAntigravitySandbox(
  profileId: string,
  scratchHome: string,
  realHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<{
  env: Record<string, string>;
  protectedReadRoots: string[];
  connectSockets: string[];
}> {
  requireAntigravityLogin(profileId);
  const proxyEnv = await resolveProviderProxyEnv(profileId);
  const sandboxHome = join(scratchHome, ".antigravity-home");
  mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
  ensureMacOSKeychainAccess(sandboxHome, realHome, platform);

  const protectedReadRoots: string[] = [];
  const connectSockets: string[] = [];
  const env: Record<string, string> = {
    ...proxyEnv,
    FOUNDRY_ANTIGRAVITY_SANDBOX_HOME: sandboxHome,
  };

  if (platform === "darwin") {
    for (const candidate of [
      join(realHome, "Library", "Keychains"),
      join(realHome, "Library", "Preferences", "com.apple.security.plist"),
    ]) {
      if (existsSync(candidate)) protectedReadRoots.push(canonical(candidate));
    }
  } else if (platform === "linux") {
    const dbusSocket = linuxSessionDbusSocket();
    if (dbusSocket) {
      connectSockets.push(dbusSocket);
      env.DBUS_SESSION_BUS_ADDRESS =
        process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${dbusSocket}`;
    }
    if (process.env.XDG_RUNTIME_DIR) {
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    }
  }

  return { env, protectedReadRoots, connectSockets };
}

// agy may share the OS login across local surfaces. Remember only the profile
// selected in the terminal login, never account identifiers or credentials.
export function antigravityLoginBinding():
  { profileId: string; generation: string } | undefined {
  const path = foundryStatePath("antigravity-login-profile.json");
  try {
    const profile = JSON.parse(readFileSync(path, "utf8"));
    return typeof profile?.profileId === "string" &&
      typeof profile.generation === "string"
      ? profile
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export function antigravityBoundProfile(): string | undefined {
  return antigravityLoginBinding()?.profileId;
}

export function bindAntigravityProfile(profileId?: string): void {
  const path = foundryStatePath("antigravity-login-profile.json");
  if (profileId)
    writePrivateJSONAtomic(path, { profileId, generation: randomUUID() });
  else rmSync(path, { force: true });
}

export function requireAntigravityLogin(profileId: string): void {
  if (process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim()) return;
  if (antigravityBoundProfile() !== profileId)
    throw new Error("Sign in to this Antigravity profile on this device.");
}
