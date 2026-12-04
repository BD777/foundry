/** Platform service management. Never detach an unregistered execution owner. */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  nativeServiceHome,
  nativeSourcePaths,
} from "../harness/native/native-runtime-paths.js";
import { currentPlatformHost } from "../platform/host/index.js";
import { processIdentity } from "../platform/process/agent-processes.js";
import { ensureWindowsPrivateStorageDirectory } from "../platform/storage.js";
import { errorMessage } from "../platform/utils.js";
import {
  executionLaunchAgent,
  getExecutionServiceBackend,
  type ExecutionServiceHelpers,
} from "./backends/index.js";
import { executionHostPaths } from "./paths.js";

export { executionLaunchAgent };

export function executionServiceSupported(): boolean {
  return getExecutionServiceBackend()?.isSupported() ?? false;
}

export function runtimeStamp(entry: string): string {
  return `${entry}:${statSync(entry).mtimeMs}`;
}

// These describe the device's execution environment, not a particular run.
// Dispatch/session credentials must never be copied into a service manifest.
export function executionServiceEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const host = currentPlatformHost;
  const keys = [
    "PATH",
    ...(host.capabilities.caseInsensitiveEnv
      ? [
          "USERPROFILE",
          "LOCALAPPDATA",
          "APPDATA",
          "SystemRoot",
          "PATHEXT",
          "ComSpec",
          "ProgramData",
          "TEMP",
          "TMP",
        ]
      : []),
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TZ",
    "FOUNDRY_STATE_ROOT",
    "FOUNDRY_STACK",
    "FOUNDRY_TOOLS_ROOT",
    "FOUNDRY_ANTIGRAVITY_BIN",
    "FOUNDRY_CODEX_BIN",
    "FOUNDRY_CLAUDE_BIN",
    "FOUNDRY_CLAUDE_MAX_TURNS",
    "CODEX_HOME",
    "CODEX_CLI_PATH",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "FOUNDRY_NATIVE_CLAUDE_GLOBAL_HOME",
    "FOUNDRY_PROXY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  return Object.fromEntries(
    keys.flatMap((key) => {
      const val =
        key === "CODEX_HOME" || key === "CLAUDE_CONFIG_DIR"
          ? nativeServiceHome(key === "CODEX_HOME" ? "codex" : "claude", env)
          : key === "CLAUDE_SECURESTORAGE_CONFIG_DIR"
            ? nativeSourcePaths("claude", env).credentialNamespace
            : host.getEnv(env, key);
      if (
        val === undefined ||
        (val === "" && key !== "CLAUDE_SECURESTORAGE_CONFIG_DIR")
      )
        return [];
      return [[key, val]];
    }),
  );
}

export function prepareExecutionSocket(paths = executionHostPaths()): void {
  const { root, socketRoot } = paths;
  if (paths.windows) {
    ensureWindowsPrivateStorageDirectory(root);
    return;
  }
  for (const path of new Set([root, socketRoot])) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error(
        "Execution service directory must belong to this user and cannot be a symlink.",
      );
    chmodSync(path, 0o700);
  }
}

/** A host beside the original one is told its own root; the original is not. */
function rootArguments(paths: ReturnType<typeof executionHostPaths>): string[] {
  return paths.root === executionHostPaths().root ? [] : [paths.root];
}

const serviceHelpers: ExecutionServiceHelpers = {
  rootArguments,
  clearSocket,
  reclaimExecutionService,
};

export async function launchExecutionService(
  entry: string,
  serverURL: string,
  paths = executionHostPaths(),
): Promise<void> {
  prepareExecutionSocket(paths);
  const env = executionServiceEnvironment();
  const backend = getExecutionServiceBackend(
    paths.windows ? "win32" : undefined,
  );
  if (!backend) {
    throw new Error("Execution service is not supported on this platform.");
  }
  await backend.launch({
    entry,
    serverURL,
    paths,
    env,
    helpers: serviceHelpers,
  });
}

export async function stopExecutionService(
  paths = executionHostPaths(),
): Promise<void> {
  const backend = getExecutionServiceBackend(
    paths.windows ? "win32" : undefined,
  );
  if (!backend) return;
  await backend.stop(paths, serviceHelpers);
}

/**
 * Replaces a runner whose process lives but does not answer: its job is
 * stopped, then the recorded owner, if it survived, is ended by exact
 * identity (TERM, then KILL after the grace). Its turns cannot progress.
 */
export async function reclaimExecutionService(
  stop: () => Promise<void> = stopExecutionService,
  identityPath = resolve(executionHostPaths().root, "identity.json"),
  graceMs = 5000,
): Promise<void> {
  let identity: { pid: number; startTime: string } | undefined;
  try {
    identity = JSON.parse(readFileSync(identityPath, "utf8"));
  } catch {}
  try {
    await stop();
  } catch (error) {
    console.error(
      `Stopping the unanswering execution service: ${errorMessage(error)}`,
    );
  }
  if (!identity?.pid) return;
  const alive = () =>
    processIdentity(identity!.pid)?.startTime === identity!.startTime;
  for (const [signal, waitMs] of [
    ["SIGTERM", graceMs],
    ["SIGKILL", 2000],
  ] as const) {
    if (!alive()) return;
    try {
      process.kill(identity.pid, signal);
    } catch {}
    for (let waited = 0; waited < waitMs && alive(); waited += 100)
      await new Promise((r) => setTimeout(r, 100));
  }
  if (alive())
    throw new Error(
      `The unanswering execution host ${identity.pid} survived SIGKILL.`,
    );
}

function clearSocket(paths = executionHostPaths()): void {
  try {
    unlinkSync(paths.socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (paths.socketRoot !== paths.root)
    try {
      rmdirSync(paths.socketRoot);
    } catch (error) {
      if (
        !["ENOENT", "ENOTEMPTY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
}
