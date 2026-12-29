/**
 * Service installation coordinator — delegates OS mechanics to
 * `install/service/{darwin,linux,win32}.ts`.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { daemonLockHolder } from "../device/device-pairing.js";
import {
  isManagedNativeRuntimePath,
  nativeServiceHome,
  nativeSourcePaths,
} from "../harness/native/native-runtime-paths.js";
import type { DaemonConfig } from "../platform/config.js";
import { daemonConfigPath, readDaemonConfig } from "../platform/config.js";
import { currentPlatformHost } from "../platform/host/index.js";
import { servicePath } from "../platform/path-list.js";
import { processIdentity } from "../platform/process/agent-processes.js";
import { foundryStatePath } from "../platform/state-root.js";
import { optionEnabled } from "../platform/utils.js";
import {
  environmentVariablesXML as darwinEnvironmentVariablesXML,
  launchdPlistPath,
  xmlEscape,
} from "./service/darwin.js";
import { getServiceManager, type ServiceHost } from "./service/index.js";
import {
  parseSystemdEnvironment,
  systemdEnvironmentLines,
  systemdUnitPath,
} from "./service/linux.js";
import {
  bestEffort,
  daemonLogDir,
  serviceLabel,
  serviceLogPaths,
  systemdUnitName,
  watchdogLabel,
} from "./service/shared.js";

export {
  bestEffort,
  daemonLogDir,
  launchdPlistPath,
  parseSystemdEnvironment,
  serviceLabel,
  serviceLogPaths,
  systemdEnvironmentLines,
  systemdUnitName,
  systemdUnitPath,
  watchdogLabel,
  xmlEscape,
  type ServiceHost,
};

/** The variables that select this stack; a service must run with them. */
function stackEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["FOUNDRY_STACK", "FOUNDRY_STATE_ROOT"]) {
    const value = currentPlatformHost.getEnv(process.env, key)?.trim();
    if (value) env[key] = value;
  }
  return env;
}

export function serviceArgs(config: DaemonConfig, cliPath?: string): string[] {
  return [
    cliPath ?? process.argv[1] ?? "foundry-worker",
    "daemon",
    "--server",
    config.serverURL,
    // A device may have no workspace yet; it starts without one.
    ...(config.workspacePath ? ["--workspace", config.workspacePath] : []),
  ];
}

export function serviceEnvironment(
  installed: Record<string, string> = installedServiceEnvironment(),
  { fromShell = true }: { fromShell?: boolean } = {},
): Record<string, string> {
  const host = currentPlatformHost;
  const user = process.env.USER ?? basename(homedir());
  const env: Record<string, string> = host.capabilities.caseInsensitiveEnv
    ? stackEnvironment()
    : {
        ...stackEnvironment(),
        HOME: homedir(),
        LOGNAME: process.env.LOGNAME ?? user,
        PATH: servicePath(
          process.env.PATH ??
            [
              resolve(homedir(), ".local", "bin"),
              dirname(process.execPath),
              "/opt/homebrew/bin",
              "/usr/local/bin",
              "/usr/bin",
              "/bin",
              "/usr/sbin",
              "/sbin",
            ].join(":"),
        ),
        SHELL: process.env.SHELL ?? "/bin/bash",
        USER: user,
      };

  // A Foundry session's shell carries that session's proxy and native homes,
  // not settings the person gave the service, and an update keeps what the
  // service has: in both cases only the installed values count.
  const shell: NodeJS.ProcessEnv =
    !fromShell || insideFoundrySession(process.env)
      ? { HOME: process.env.HOME }
      : process.env;
  for (const key of passthroughKeys) {
    // Windows sessions get their login PATH from Task Scheduler and use
    // case-insensitive environment names (only keep uppercase canonical keys).
    let value = host.capabilities.caseInsensitiveEnv
      ? key === key.toUpperCase()
        ? (host.getEnv(shell, key) ?? host.getEnv(installed, key))
        : undefined
      : (shell[key] ?? installed[key]);
    if (proxyKeys.has(key) && value && sessionScopedProxy(value))
      value = undefined;
    if (key === "CODEX_HOME" || key === "CLAUDE_CONFIG_DIR") {
      value = nativeServiceHome(key === "CODEX_HOME" ? "codex" : "claude", {
        ...installed,
        ...shell,
      });
    }
    if (
      key === "CLAUDE_SECURESTORAGE_CONFIG_DIR" ||
      key === "FOUNDRY_NATIVE_CLAUDE_GLOBAL_HOME"
    ) {
      const sources = nativeSourcePaths(
        "claude",
        shell.CLAUDE_CONFIG_DIR !== undefined
          ? shell
          : { ...installed, ...shell },
      );
      value =
        key === "CLAUDE_SECURESTORAGE_CONFIG_DIR"
          ? sources.credentialNamespace
          : sources.globalConfigHome;
      if (isManagedNativeRuntimePath(value))
        value = key === "CLAUDE_SECURESTORAGE_CONFIG_DIR" ? "" : undefined;
    }
    if (
      value !== undefined &&
      (value !== "" || key === "CLAUDE_SECURESTORAGE_CONFIG_DIR")
    ) {
      env[key] = value;
    }
  }

  return env;
}

function insideFoundrySession(env: NodeJS.ProcessEnv): boolean {
  return [
    "FOUNDRY_SESSION_ID",
    "FOUNDRY_SESSION_TOKEN",
    "FOUNDRY_WORKSPACE",
    "FOUNDRY_WORKSPACE_ID",
    "FOUNDRY_AGENT_PROFILE",
    "FOUNDRY_SESSION_SOURCE",
    "FOUNDRY_RUNTIME_CONFIG_ISOLATED",
    "FOUNDRY_NATIVE_CLAUDE_SOURCE_HOME",
    "FOUNDRY_NATIVE_CODEX_SOURCE_HOME",
  ].some((key) => Boolean(env[key]?.trim()));
}

const proxyKeys = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]);

function sessionScopedProxy(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      Boolean(url.username || url.password) &&
      ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

const passthroughKeys = [
  "FOUNDRY_PROXY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "FOUNDRY_NATIVE_CLAUDE_GLOBAL_HOME",
  "CODEX_CLI_PATH",
  "CODEX_HOME",
  "FOUNDRY_AGENT_AUTO_UPDATE",
  "FOUNDRY_ANTIGRAVITY_BIN",
  "FOUNDRY_CLAUDE_BIN",
  "FOUNDRY_CLAUDE_MAX_TURNS",
  "FOUNDRY_CODEX_BIN",
];

/** The environment of this stack's installed service, if there is one. */
export function installedServiceEnvironment(): Record<string, string> {
  return getServiceManager()?.readEnvironment() ?? {};
}

export function environmentVariablesXML(
  env: Record<string, string> = serviceEnvironment(),
): string {
  return darwinEnvironmentVariablesXML(env);
}

/** Installs the login service; says whether the worker is now running. */
export function installService(
  args: string[],
  host: ServiceHost = {},
): boolean {
  const manager = getServiceManager();
  if (!manager) {
    throw new Error("install-service supports macOS, Linux and Windows.");
  }
  const env = serviceEnvironment(installedServiceEnvironment(), {
    fromShell: !host.keepSettings,
  });
  const config = readDaemonConfig();
  if (!config) {
    throw new Error(
      "Run foundry-worker pair --server <url> --workspace <path> before install-service.",
    );
  }
  const noStart = optionEnabled(args, "--no-start");
  mkdirSync(daemonLogDir, { recursive: true });
  return manager.install({
    config,
    host,
    env,
    logs: serviceLogPaths(),
    noStart,
    serviceArgs: serviceArgs(config, host.cliPath),
  });
}

/** Whether this stack has a login service installed. */
export function serviceInstalled(): boolean {
  return getServiceManager()?.isInstalled() ?? false;
}

/**
 * Stop the running daemon of this stack. Under Foundry Worker.app the daemon
 * is the app's child, so removing or restarting the launchd job alone would
 * leave it running; the daemon lock names its process.
 */
export async function stopDaemonProcess(): Promise<void> {
  const pid = daemonLockHolder();
  if (pid === undefined) return;
  const identity = processIdentity(pid);
  if (!identity) return;
  const alive = () => processIdentity(pid)?.startTime === identity.startTime;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && alive(); i++)
    await new Promise((done) => setTimeout(done, 100));
  if (alive()) process.kill(pid, "SIGKILL");
}

/** Rewrites the service for a new runtime; says whether the worker restarted. */
export async function reinstallService(host: ServiceHost): Promise<boolean> {
  const manager = getServiceManager();
  if (!manager) {
    throw new Error("install-service supports macOS, Linux and Windows.");
  }
  return manager.reinstall(host, { stopDaemonProcess, installService });
}

export function uninstallService(): void {
  const manager = getServiceManager();
  if (!manager) {
    throw new Error("uninstall-service supports macOS, Linux and Windows.");
  }
  manager.uninstall();
}

export function status(): void {
  const config = readDaemonConfig();
  console.log(`Config: ${config ? daemonConfigPath() : "not paired"}`);
  const manager = getServiceManager();
  const version = manager?.installedVersionLabel();
  if (version) console.log(`Installed version: ${version}`);
  if (existsSync(foundryStatePath("Foundry Worker.app")))
    console.log(`Hosted by: ${foundryStatePath("Foundry Worker.app")}`);
  if (config) {
    console.log(`Server: ${config.serverURL}`);
    console.log(
      `Workspace: ${config.workspacePath || "none yet (add one from the Workspaces page)"}`,
    );
  }
  if (!manager) {
    console.log("Service: unsupported platform");
    return;
  }
  manager.printStatus();
}
