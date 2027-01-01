import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import {
  currentPlatformHost,
  getPlatformHost,
} from "../../platform/host/index.js";
import { getPlatformKeyring } from "../../platform/keyring/index.js";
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

/**
 * Candidate Antigravity CLI locations in priority order. On Windows the
 * official PowerShell installer places `agy.exe` in `%LOCALAPPDATA%\agy\bin`.
 */
export function antigravityCommandCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const host = getPlatformHost(platform);
  const pinned = host.getEnv(env, "FOUNDRY_ANTIGRAVITY_BIN")?.trim();
  if (pinned) return [pinned];
  if (host.capabilities.caseInsensitiveEnv) {
    const localAppData = host.getEnv(env, "LOCALAPPDATA")?.trim();
    return [
      win32.join(antigravityBinDir(), "agy.exe"),
      ...(localAppData
        ? [win32.join(localAppData, "agy", "bin", "agy.exe")]
        : []),
      "agy",
    ];
  }
  return [join(antigravityBinDir(), "agy")];
}

export function antigravityExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const host = getPlatformHost(platform);
  const pinned = host.getEnv(env, "FOUNDRY_ANTIGRAVITY_BIN")?.trim();
  if (pinned) return pinned;
  if (host.capabilities.caseInsensitiveEnv) {
    for (const candidate of antigravityCommandCandidates(env, platform)) {
      const resolved = host.resolveExecutable(candidate, env);
      if (resolved) return resolved;
    }
    return win32.join(antigravityBinDir(), "agy.exe");
  }
  return join(antigravityBinDir(), "agy");
}

export function antigravityHome(profileId = "antigravity_local"): string {
  const sandboxHome = process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim();
  if (sandboxHome) return sandboxHome;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(profileId))
    throw new Error("Invalid Antigravity profile ID.");
  return foundryStatePath("native-runtime", "antigravity", profileId);
}

/**
 * The folders agy takes a workspace's customizations from: the documented
 * one and three it reads too (each ran a hook with agy 1.6.7).
 */
const antigravityWorkspaceFolders = [".agents", ".agent", "_agents", "_agent"];

/**
 * Where agy reads the hooks of a workspace: `hooks.json` in those folders, in
 * it and in the folders above it (its repository's root), and in the plugins
 * beside them. agy has no switch that turns hooks off.
 */
export function antigravityHookFiles(workspacePath: string): string[] {
  const files: string[] = [];
  for (let dir = resolve(workspacePath); ; dir = dirname(dir)) {
    for (const folder of antigravityWorkspaceFolders) {
      files.push(join(dir, folder, "hooks.json"));
      const plugins = join(dir, folder, "plugins");
      if (!existsSync(plugins)) continue;
      for (const name of readdirSync(plugins))
        files.push(
          join(plugins, name, "hooks.json"),
          join(plugins, name, "hooks", "hooks.json"),
        );
    }
    if (dirname(dir) === dir) return files;
  }
}

/**
 * Exposes the host OS keyring inside an isolated profile HOME where needed
 * (macOS login keychain symlinks; no-op on Linux and Windows).
 */
export function ensureMacOSKeychainAccess(
  profileHome: string,
  realHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  getPlatformKeyring(platform).prepareIsolatedHome(profileHome, realHome);
}

/** One launch recipe for the terminal login, ACP operations and Chat. agy
 * interprets app-data-dir relative to gemini-dir, even for absolute values. */
export function antigravityInvocation(
  profileId: string,
  options: {
    geminiDir?: string;
    baseEnv?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
) {
  const host = options.platform
    ? getPlatformHost(options.platform)
    : currentPlatformHost;
  const keyring = getPlatformKeyring(host.platform);
  const home = antigravityHome(profileId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME?.trim()) {
    keyring.prepareIsolatedHome(home);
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
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "PATHEXT",
      "ComSpec",
      "ProgramData",
      "TEMP",
      "TMP",
    ]) {
      const value = host.getEnv(process.env, key);
      if (value) env[key] = value;
    }
  }
  // On Windows, keep native USERPROFILE/APPDATA/LOCALAPPDATA intact so agy
  // uses Windows Credential Manager and user git/ssh natively; --gemini-dir
  // and --app-data-dir still isolate profile data and Workspace Skill Scope.
  if (!host.capabilities.caseInsensitiveEnv) {
    env.HOME = home;
  }
  return {
    command: antigravityExecutable({ ...process.env, ...env }, host.platform),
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
  const keyringAccess = getPlatformKeyring(platform).prepareSandboxAccess(
    sandboxHome,
    realHome,
  );
  return {
    env: {
      ...proxyEnv,
      ...keyringAccess.env,
      FOUNDRY_ANTIGRAVITY_SANDBOX_HOME: sandboxHome,
    },
    protectedReadRoots: keyringAccess.protectedReadRoots,
    connectSockets: keyringAccess.connectSockets,
  };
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
