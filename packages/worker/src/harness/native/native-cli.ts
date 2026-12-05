import { nativeAccountFingerprint } from "./native-account.js";
import {
  runtimeDescriptor,
  runtimeUpdateState,
} from "../agent-runtime/state.js";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, win32 } from "node:path";
import type { NativeCli } from "@bd777/foundry-protocol";
import {
  currentPlatformHost,
  getPlatformHost,
} from "../../platform/host/index.js";
import { nativeCliInvocation } from "./native-invocation.js";
import { errorMessage } from "../../platform/utils.js";

import {
  antigravityBinDir,
  antigravityCommandCandidates,
} from "./antigravity.js";
import { antigravityKeyring } from "./antigravity-keyring.js";
type ManagedRuntime = "claude" | "codex";
type Runtime = ManagedRuntime | "antigravity";

/**
 * The official standalone installers for each runtime on the current OS.
 */
export const nativeCliInstallCommands: Record<Runtime, string> = {
  get antigravity() {
    if (currentPlatformHost.capabilities.caseInsensitiveEnv) {
      return "irm https://antigravity.google/cli/install.ps1 | iex";
    }
    const dir = antigravityBinDir().replaceAll("'", "'\\''");
    return `curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir '${dir}'`;
  },
  get claude() {
    return currentPlatformHost.capabilities.caseInsensitiveEnv
      ? "winget install --id Anthropic.ClaudeCode -e --accept-package-agreements --accept-source-agreements"
      : "curl -fsSL https://claude.ai/install.sh | bash -s stable";
  },
  get codex() {
    return currentPlatformHost.capabilities.caseInsensitiveEnv
      ? "npm.cmd install -g @openai/codex"
      : "curl -fsSL https://chatgpt.com/codex/install.sh | sh";
  },
};

/**
 * How to update the program found at `command`. Claude Code updates itself
 * however it was installed; Codex updates through whatever installed it.
 */
export function nativeCliUpdateCommand(
  runtime: Runtime,
  command: string,
): string {
  if (runtime === "antigravity") return "agy update";
  if (runtime === "claude") return "claude update";
  if (currentPlatformHost.capabilities.caseInsensitiveEnv)
    return /\.(cmd|bat)$/i.test(command)
      ? "npm.cmd install -g @openai/codex@latest"
      : "Update Codex using its original Windows installer.";
  let path = command;
  try {
    path = realpathSync(commandPath(command));
  } catch {
    // Not resolvable on disk; fall back to the standalone installer.
  }
  if (path.includes("/node_modules/"))
    return "npm install -g @openai/codex@latest";
  if (path.includes("/Caskroom/")) return "brew upgrade --cask codex";
  if (path.includes(".app/Contents/")) return "Update the Codex or ChatGPT app";
  return nativeCliInstallCommands.codex;
}

/** A bare command name's location on PATH. */
function commandPath(command: string): string {
  return currentPlatformHost.resolveExecutable(command) ?? command;
}

/**
 * The first Claude Code that brings a session's timers back on resume as
 * fired then. Before it (2.1.289 and earlier), a resumed process holds them
 * as due since they were created and fires each at once.
 */
export const claudeTimerResumeVersion = "2.1.291";

/**
 * The oldest program version Foundry works with: for Claude Code the one
 * session timers need (claudeTimerResumeVersion); Codex uses the stable
 * native catalog baseline. Neither follows an Agent SDK's `claudeCodeVersion`:
 * Foundry tracks the latest SDK and CLI releases independently, and the SDK
 * is often a release ahead of the CLI it is paired with.
 */
export function minimumCliVersion(runtime: Runtime): string | undefined {
  if (runtime === "antigravity") return undefined;
  return runtime === "claude" ? claudeTimerResumeVersion : "0.159.1";
}

/** The first `x.y.z` in a `--version` line (`2.1.288 (Claude Code)`, `codex-cli 0.153.4`). */
export function parseCliVersion(output: string): string | undefined {
  return /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(
    output,
  )?.[0];
}

/** Whether `version` is older than `minimum`, comparing x.y.z numerically. */
export function isOlderVersion(version: string, minimum: string): boolean {
  const a = version.split("-")[0]!.split(".").map(Number);
  const b = minimum.split("-")[0]!.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return version.includes("-") && !minimum.includes("-");
}

const cache = new Map<Runtime, { until: number; value: NativeCli }>();

export function clearNativeCliCache(): void {
  cache.clear();
  clearDeviceCommands();
}

/**
 * Only protocol fields cross the registration boundary; retry counters stay
 * local. A missing runtime reports only an install the person started, while
 * it runs or after it failed: the scheduler's own notes about a runtime that
 * is not there are not news.
 */
function nativeRuntimeUpdate(
  runtime: ManagedRuntime,
  installed: boolean,
): NativeCli["update"] {
  let update: ReturnType<typeof runtimeUpdateState>;
  try {
    update = runtimeUpdateState(runtime);
  } catch (error) {
    console.error(
      `Reading ${runtime} runtime-update bookkeeping failed; continuing without it: ${errorMessage(error)}`,
    );
    return undefined;
  }
  if (!update) return undefined;
  if (
    !installed &&
    !(update.install && ["updating", "failed"].includes(update.state))
  )
    return undefined;
  const { state, checkedAt, target, sdkTarget, current, detail, nextCheckAt } =
    update;
  return { state, checkedAt, target, sdkTarget, current, detail, nextCheckAt };
}

/**
 * The device's program for a runtime, with its version against the minimum.
 * This only inspects the program. Runtime-update bookkeeping belongs to the
 * daemon and is added by nativeCliWithUpdate().
 */
export function nativeCli(runtime: Runtime): NativeCli {
  const cached = cache.get(runtime);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = detectNativeCli(runtime);
  cache.set(runtime, { until: Date.now() + 60_000, value });
  return value;
}

/** Daemon-facing program status, including the Worker's own update bookkeeping. */
export function nativeCliWithUpdate(runtime: Runtime): NativeCli {
  const cli = nativeCli(runtime);
  if (runtime === "antigravity") return cli;
  return {
    ...cli,
    update: nativeRuntimeUpdate(runtime, cli.installed),
  };
}

function detectNativeCli(runtime: Runtime): NativeCli {
  const installCommand = nativeCliInstallCommands[runtime];
  const found = resolveDeviceCommand(
    runtime === "antigravity"
      ? antigravityCommandCandidates()
      : runtime === "claude"
        ? claudeCommandCandidates()
        : codexCommandCandidates(),
  );
  if (!found)
    return {
      installed: false,
      installCommand,
    };
  const version = parseCliVersion(found.versionOutput);
  const minimumVersion = minimumCliVersion(runtime);
  const keyring = runtime === "antigravity" ? antigravityKeyring() : undefined;
  return {
    installed: true,
    version,
    path: commandPath(found.command),
    generation:
      runtime === "antigravity"
        ? `${found.command}:${version}`
        : `${runtimeDescriptor(runtime)?.generation ?? commandPath(found.command)}:${version}:${nativeAccountFingerprint(runtime)}`,
    minimumVersion,
    outdated: Boolean(
      version && minimumVersion && isOlderVersion(version, minimumVersion),
    ),
    installCommand,
    updateCommand: nativeCliUpdateCommand(runtime, found.command),
    ...(keyring ? { keyring } : {}),
  };
}

/** A sentence for a health row when the program is older than needed. */
export function outdatedNote(
  runtime: Runtime,
  cli: NativeCli,
): string | undefined {
  if (!cli.outdated) return undefined;
  const name = runtime === "claude" ? "Claude Code" : "Codex";
  return `${name} ${cli.version} is older than the ${cli.minimumVersion} Foundry needs. Update it on this device: ${cli.updateCommand}`;
}

/**
 * Candidate Claude Code CLI locations, in priority order. The native
 * installer puts the CLI in `~/.local/bin/claude`, which launchd-managed
 * daemons do not inherit through PATH, so it is probed explicitly.
 */
export function claudeCommandCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform = currentPlatformHost.platform,
): string[] {
  const host = getPlatformHost(platform);
  const pinned = host.getEnv(env, "FOUNDRY_CLAUDE_BIN")?.trim();
  if (pinned) return [pinned];
  if (host.capabilities.caseInsensitiveEnv)
    return windowsCommandCandidates("claude", env, home);
  return [
    env.FOUNDRY_CLAUDE_BIN,
    runtimeDescriptor("claude")?.executable,
    "claude",
    resolve(home, ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
  ].filter((value): value is string => Boolean(value));
}

export function resolveClaudeCommand(): string {
  const found = resolveDeviceCommand(claudeCommandCandidates());
  if (!found)
    throw new Error(
      "Claude Code CLI is not available on PATH or in common install locations",
    );
  return found.command;
}

/**
 * Candidate Codex CLI locations, in priority order. The ChatGPT desktop app
 * ships the CLI inside its bundle, which is the only copy on many machines, so
 * every lookup has to share this list rather than keep its own.
 */
export function codexCommandCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform = currentPlatformHost.platform,
): string[] {
  const host = getPlatformHost(platform);
  const pinned =
    host.getEnv(env, "FOUNDRY_CODEX_BIN")?.trim() ||
    host.getEnv(env, "CODEX_CLI_PATH")?.trim();
  if (pinned) return [pinned];
  if (host.capabilities.caseInsensitiveEnv)
    return windowsCommandCandidates("codex", env, home);
  return [
    env.FOUNDRY_CODEX_BIN,
    env.CODEX_CLI_PATH,
    runtimeDescriptor("codex")?.executable,
    "codex",
    resolve(home, ".local/bin/codex"),
    "/opt/homebrew/bin/codex",
    // The ChatGPT desktop app (which hosts Codex) ships its CLI under
    // Contents/Resources/codex-cli/bin, as seen in ChatGPT.app with
    // codex-cli 0.160.1; a per-user install lives under ~/Applications.
    ...["/Applications", resolve(home, "Applications")].flatMap((apps) =>
      ["ChatGPT.app", "Codex.app"].map((app) =>
        resolve(apps, app, "Contents/Resources/codex-cli/bin/codex"),
      ),
    ),
  ].filter((value): value is string => Boolean(value));
}

function windowsCommandCandidates(
  runtime: ManagedRuntime,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const winHost = getPlatformHost("win32");
  const local = winHost.getEnv(env, "LOCALAPPDATA");
  const roaming = winHost.getEnv(env, "APPDATA");
  const managed = currentPlatformHost.capabilities.caseInsensitiveEnv
    ? runtimeDescriptor(runtime)?.executable
    : undefined;
  return [
    ...(managed ? [managed] : []),
    runtime,
    win32.join(home, ".local", "bin", `${runtime}.exe`),
    ...(local
      ? [win32.join(local, "Microsoft", "WinGet", "Links", `${runtime}.exe`)]
      : []),
    ...(roaming ? [win32.join(roaming, "npm", `${runtime}.cmd`)] : []),
  ];
}

export function resolveCodexCommand(): string {
  const found = resolveDeviceCommand(codexCommandCandidates());
  if (!found)
    throw new Error(
      "Codex CLI is not available on PATH or in common install locations",
    );
  return found.command;
}

/** A device program that runs, and what its `--version` printed. */
export interface DeviceCommand {
  command: string;
  versionOutput: string;
}

const deviceCommands = new Map<
  string,
  { until: number; found: DeviceCommand | undefined }
>();

/**
 * The first candidate that runs `--version`. Every lookup of the device's
 * Claude Code and Codex goes through here, so they all agree on which program
 * Foundry runs; the answer is kept for a minute because each probe starts the
 * program. Only the first lookup waits for the probe: an older answer is
 * returned while a fresh one is probed in the background, because a blocking
 * probe of a slow program at every registration kept the worker from
 * answering the server.
 */
export function resolveDeviceCommand(
  candidates: string[],
): DeviceCommand | undefined {
  const host = currentPlatformHost;
  const windows = host.capabilities.caseInsensitiveEnv;
  const path = host.getEnv(process.env, "PATH");
  const key = JSON.stringify([
    candidates,
    path,
    windows ? host.getEnv(process.env, "PATHEXT") : undefined,
  ]);
  if (windows)
    candidates = candidates.flatMap(
      (candidate) => host.resolveExecutable(candidate) ?? [],
    );
  const cached = deviceCommands.get(key);
  if (cached && cached.until > Date.now()) return cached.found;
  if (cached) {
    refreshDeviceCommand(key, candidates);
    return cached.found;
  }
  let found: DeviceCommand | undefined;
  let slow: string | undefined;
  for (const candidate of candidates) {
    const invocation = nativeCliInvocation(candidate, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      env: invocation.env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: true,
      encoding: "utf8",
      stdio: "pipe",
      timeout: probeTimeouts().first,
    });
    if (result.status === 0) {
      found = {
        command: candidate,
        versionOutput: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      };
      break;
    }
    if (timedOut(result.error)) slow ??= candidate;
  }
  // A program that started but did not answer in time is there, only slow
  // (a large binary's first start on a busy Mac took 8.5 s): it is not "not
  // installed". Its version follows from a background probe that waits longer.
  if (!found && slow) {
    found = { command: slow, versionOutput: "" };
    deviceCommands.set(key, { until: 0, found });
    refreshDeviceCommand(key, candidates);
    return found;
  }
  deviceCommands.set(key, { until: Date.now() + 60_000, found });
  return found;
}

/**
 * A device-program probe (`--version`, a login status) blocks the worker for
 * at most `first`; one that did not answer by then is retried in the
 * background for up to `background`. Tests shorten both with
 * FOUNDRY_CLI_PROBE_TIMEOUT_MS (the background one is six times it).
 */
export function probeTimeouts(blocking = 10_000): {
  first: number;
  background: number;
} {
  const override = Number(process.env.FOUNDRY_CLI_PROBE_TIMEOUT_MS);
  return override > 0
    ? { first: override, background: override * 6 }
    : { first: blocking, background: 60_000 };
}

/** The probe was stopped for taking too long: the program started, it is slow. */
export function timedOut(error: unknown): boolean {
  const value = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return Boolean(
    value &&
    (value.code === "ETIMEDOUT" ||
      (value.killed === true &&
        value.signal === "SIGTERM" &&
        value.code == null)),
  );
}

const refreshing = new Set<string>();
let deviceCommandsGeneration = 0;

type Probe =
  { state: "found"; found: DeviceCommand } | { state: "slow" | "missing" };

function probeVersion(candidate: string): Promise<Probe> {
  return new Promise((resolveProbe) => {
    const invocation = nativeCliInvocation(candidate, ["--version"]);
    execFile(
      invocation.command,
      invocation.args,
      {
        encoding: "utf8",
        env: invocation.env,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        windowsHide: true,
        timeout: probeTimeouts().background,
      },
      (error, stdout, stderr) =>
        resolveProbe(
          !error
            ? {
                state: "found",
                found: {
                  command: candidate,
                  versionOutput: `${stdout}${stderr}`,
                },
              }
            : { state: timedOut(error) ? "slow" : "missing" },
        ),
    );
  });
}

function refreshDeviceCommand(key: string, candidates: string[]): void {
  if (refreshing.has(key)) return;
  refreshing.add(key);
  const generation = deviceCommandsGeneration;
  void (async () => {
    let found: DeviceCommand | undefined;
    let slow = false;
    for (const candidate of candidates) {
      const probe = await probeVersion(candidate);
      if (probe.state === "found") {
        found = probe.found;
        break;
      }
      if (probe.state === "slow") slow = true;
    }
    // A program too slow to answer even now keeps the earlier answer: a busy
    // device does not uninstall it.
    if (!found && slow) found = deviceCommands.get(key)?.found;
    // A clear while probing (an install or update) makes this answer stale.
    if (generation === deviceCommandsGeneration)
      deviceCommands.set(key, { until: Date.now() + 60_000, found });
  })().finally(() => refreshing.delete(key));
}

export function clearDeviceCommands(): void {
  deviceCommandsGeneration += 1;
  deviceCommands.clear();
}
