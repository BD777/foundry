import { removeSkillSnapshotTree } from "../skills/skill-snapshot-permissions.js";
import { daemonCameOnline, readDaemonHealth } from "../daemon/daemon-health.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setWorkerProxy } from "../platform/server-link/server-proxy.js";
import { serverFetch } from "../platform/server-link/server-proxy.js";
/**
 * Installing the worker from its npm package, the one-command path:
 *
 *   npx -y <package>@latest install --server <url> --token <pairing-token>
 *
 * npx runs the package from a temporary cache, so `install` first installs
 * the package into a stable runtime directory (<state root>/runtime/<version>,
 * with `current` pointing at the one in use) and the login service runs the
 * worker from there. `update` installs a newer version next to it, switches
 * `current` and restarts the service; `uninstall` removes the service.
 *
 * A server that serves its own worker packages (`/api/worker/release`, e.g. a
 * development build) is followed instead of npm: `install` and `update` take
 * that server's packages, and its bootstrap command runs them through npx:
 *
 *   npx -y --package=<server>/api/worker/packages/<protocol>.tgz \
 *     --package=<server>/api/worker/packages/<worker>.tgz foundry-worker install …
 *
 * A machine (per stack) holds one worker: `install` on a machine whose worker
 * is already paired and installed changes nothing.
 */

import { stopExecutionHost } from "../execution-host/fleet.js";
import {
  downgradeBlocker,
  stopHostsForDowngradeVariable,
} from "../execution-host/rollback.js";
import {
  knownHostRoots,
  pinnedHostEntries,
  readHostIdentity,
} from "../execution-host/roots.js";
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  createWriteStream,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import type { WorkerRelease } from "@bd777/foundry-protocol";
import { readDaemonConfig } from "../platform/config.js";
import { redactSecrets } from "../platform/secret-redaction.js";
import { setup } from "../daemon/cli-commands.js";
import { removeWorkerApp } from "./mac-worker-app.js";
import {
  reinstallService,
  serviceInstalled,
  stopDaemonProcess,
  uninstallService,
} from "./service.js";
import {
  defaultStateRoot,
  foundryStatePath,
  foundryStateRoot,
  stackStateParent,
} from "../platform/state-root.js";
import {
  holdSelfUpdateLock,
  releaseSelfUpdateLock,
} from "./self-update-lock.js";
import {
  recordSelfUpdateEnd,
  recordSelfUpdateStep,
} from "./self-update-status.js";
import { errorMessage, optionEnabled, optionValue } from "../platform/utils.js";
import {
  ownPackage,
  localWorkerInvocation,
  type PackageIdentity,
  runtimeRoot,
  workerShimPath,
} from "./worker-identity.js";
import { windowsEnv, windowsShimInvocation } from "../platform/windows.js";
import { probeWindowsProcess } from "../platform/process/windows-identity.js";
import {
  activateWindowsRuntime,
  pruneWindowsRuntimes,
  readWindowsRuntime,
  rollbackWindowsRuntime,
  writeWindowsCommand,
} from "./windows-runtime.js";
import { runWindowsTask } from "./windows-service.js";
import { installFoundryCommand, writeCommandShim } from "./foundry-command.js";

export { ownPackage, runtimeRoot, workerShimPath };
export type { PackageIdentity };

/** The worker CLI of the runtime in use; the service starts this path. */
export function currentRuntimeCli(name: string): string {
  const root = runtimeRoot();
  const directory =
    process.platform === "win32"
      ? readWindowsRuntime(root)?.current
      : "current";
  if (!directory) throw new Error("No active Foundry Worker runtime");
  return join(root, directory, "node_modules", name, "dist", "cli.js");
}

/**
 * Writes this machine's `foundry-worker` command: it runs the installed
 * runtime through `current`, so an update needs no rewrite, with the stack the
 * service uses. Checking or updating a device then needs no npm download.
 */
export function writeWorkerShim(
  name: string,
  node: string = process.execPath,
): string | undefined {
  if (process.platform === "win32")
    return writeWindowsCommand(workerShimPath(), name, "worker");
  if (process.platform !== "darwin" && process.platform !== "linux")
    return undefined;
  return writeCommandShim(workerShimPath(), {
    header: "Foundry worker on this machine; written by install and update.",
    cli: currentRuntimeCli(name),
    node,
  });
}

function reportWorkerShim(name: string): void {
  const path = writeWorkerShim(name);
  if (!path) return;
  const shown = localWorkerInvocation(path);
  console.log(
    `Run \`${shown} doctor\` to check this device, \`${shown} update\` to update it.`,
  );
  for (const line of installFoundryCommand(name)) console.log(line);
}

/** Version of the installed runtime in use, if `install` installed one. */
export function currentRuntimeVersion(name: string): string | undefined {
  try {
    return (
      JSON.parse(
        readFileSync(
          join(dirname(currentRuntimeCli(name)), "..", "package.json"),
          "utf8",
        ),
      ) as PackageIdentity
    ).version;
  } catch {
    return undefined;
  }
}

/** What `install` finds on this machine for this stack. */
export interface ExistingWorker {
  serverURL?: string;
  paired: boolean;
  serviceInstalled: boolean;
}

export function existingWorker(): ExistingWorker {
  const config = readDaemonConfig();
  return {
    serverURL: config?.serverURL,
    paired: Boolean(config?.deviceCredential),
    serviceInstalled: serviceInstalled(),
  };
}

/**
 * The decision `install` makes about an existing worker: nothing to do when
 * this machine already runs a worker for that server, refuse when it belongs
 * to another server, otherwise install.
 */
export function installDecision(
  existing: ExistingWorker,
  serverURL: string,
): "install" | "already-installed" | "other-server" {
  if (!existing.paired || !existing.serviceInstalled) return "install";
  return existing.serverURL === serverURL
    ? "already-installed"
    : "other-server";
}

/** Download Foundry tarballs with the same transport as control traffic. npm sees local paths. */
export async function withDownloadedWorkerPackages<T>(
  specs: string[],
  run: (localSpecs: string[]) => T | Promise<T>,
): Promise<T> {
  const root = foundryStatePath("worker-downloads");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(root, "packages-"));
  try {
    const localSpecs: string[] = [];
    for (const spec of specs) {
      if (!/^https?:\/\//.test(spec)) {
        localSpecs.push(spec);
        continue;
      }
      const response = await serverFetch(spec, {
        signal: AbortSignal.timeout(5 * 60_000),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(
          `Worker package download returned HTTP ${response.status}`,
        );
      }
      const file = join(directory, `${localSpecs.length}.tgz`);
      await pipeline(
        Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream,
        ),
        createWriteStream(file, { mode: 0o600 }),
      );
      localSpecs.push(file);
    }
    return await run(localSpecs);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
const installDownloadedRuntime = (name: string, specs: string[]) =>
  withDownloadedWorkerPackages(specs, (local) => installRuntime(name, local));

function npmInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
): {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
} {
  const nodeDirectory = dirname(process.execPath);
  const cli = [
    join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
    join(
      nodeDirectory,
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  ].find(existsSync);
  if (cli) return { command: process.execPath, args: [cli, ...args] };

  // Some distributions install script wrappers rather than exposing npm's
  // CLI module. Run that sibling directly; its shebang finds node below.
  const executable = join(
    nodeDirectory,
    process.platform === "win32" ? "npm.cmd" : "npm",
  );
  if (existsSync(executable))
    return process.platform === "win32"
      ? windowsShimInvocation(executable, args, env)
      : { command: executable, args };
  throw new Error(
    `npm is not installed beside ${process.execPath}; install a Node.js distribution that includes npm`,
  );
}

function npmCommand(args: string[], cwd?: string) {
  const env = { ...process.env };
  const path =
    process.platform === "win32" ? windowsEnv(env, "PATH") : env.PATH;
  if (process.platform === "win32")
    for (const key of Object.keys(env))
      if (key.toUpperCase() === "PATH") delete env[key];
  env.PATH = [dirname(process.execPath), path].filter(Boolean).join(delimiter);
  const invocation = npmInvocation(args, env);
  return {
    ...invocation,
    options: {
      cwd,
      encoding: "utf8" as const,
      env: invocation.env ?? env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    },
  };
}

function runNpm(args: string[], cwd?: string) {
  const { command, args: argv, options } = npmCommand(args, cwd);
  return spawnSync(command, argv, options);
}

interface NpmResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function installWithNpm(args: string[], cwd: string): Promise<NpmResult> {
  const { command, args: argv, options } = npmCommand(args, cwd);
  // npm can run for longer than the Server's HTTP keep-alive timeout. Keep
  // processing socket events so setup can reconnect before it pairs.
  return new Promise((resolve) => {
    execFile(
      command,
      argv,
      { ...options, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          status: error ? null : 0,
          stdout,
          stderr,
          ...(error ? { error } : {}),
        });
      },
    );
  });
}

function npmOutput(result: NpmResult): string {
  return redactSecrets(
    [result.stdout, result.stderr, result.error?.message]
      .filter(Boolean)
      .join("\n"),
  ).trim();
}

function npmFailureDetail(result: NpmResult): string {
  const output = npmOutput(result);
  if (!output) return "";
  return "\n" + output.split(/\r?\n/).slice(-40).join("\n");
}

/**
 * Install package specs into the runtime directory and make them current.
 * Specs are what npm installs: `<name>@<version>` from the registry, or local
 * tarballs (`--from`). Returns the installed version.
 */
export async function installRuntime(
  name: string,
  specs: string[],
): Promise<string> {
  mkdirSync(runtimeRoot(), { recursive: true, mode: 0o700 });
  const staging = join(runtimeRoot(), `.staging-${process.pid}-${Date.now()}`);
  mkdirSync(staging, { recursive: true });
  // A package.json keeps npm from walking up to an unrelated project.
  writeFileSync(join(staging, "package.json"), '{"private":true}\n');
  const install = async (packages: string[]) => {
    const result = await installWithNpm(
      [...runtimeInstallArgs(staging), ...packages],
      staging,
    );
    const output = npmOutput(result);
    if (output) process.stderr.write(`${output}\n`);
    return result;
  };
  let result = await install(specs);
  if (result.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(
      `npm could not install ${specs.join(" ")}${npmFailureDetail(result)}`,
    );
  }
  recordSelfUpdateStep("installing");
  const manifest = JSON.parse(
    readFileSync(join(staging, "node_modules", name, "package.json"), "utf8"),
  ) as RuntimeManifest;
  const { required } = runtimeCompanions(manifest);
  if (required.length) {
    result = await install(required);
    if (result.status !== 0) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error(
        `npm could not install ${required.join(" ")}${npmFailureDetail(result)}`,
      );
    }
  }
  const version = manifest.version;
  if (process.platform === "win32") {
    try {
      for (const entry of ["cli.js", "foundry-cli.js"]) {
        if (!existsSync(join(staging, "node_modules", name, "dist", entry)))
          throw new Error(`The prepared Worker runtime is missing ${entry}`);
      }
      activateWindowsRuntime(runtimeRoot(), staging, version);
      return version;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  const current = join(runtimeRoot(), "current");
  let inUse: string | undefined;
  try {
    inUse = readlinkSync(current);
  } catch {
    inUse = undefined;
  }
  // A running worker's files are never replaced in place: reinstalling the
  // version in use (say, from a local build) goes into a directory of its own.
  const directory =
    inUse === undefined || runtimeVersion(inUse) !== version
      ? version
      : `${version}+${Date.now()}`;
  const target = join(runtimeRoot(), directory);
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  // Switch atomically: a service restarting now sees the old or new runtime.
  const next = join(runtimeRoot(), `.current-${process.pid}`);
  rmSync(next, { force: true });
  symlinkSync(directory, next);
  renameSync(next, current);
  pruneRuntimes(directory, inUse);
  return version;
}

interface RuntimeManifest extends PackageIdentity {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optionalDependencies?: Record<string, string>;
}

/**
 * npm arguments for the runtime. Optional packages are left out: the agent
 * SDKs list their own copies of the Claude Code and Codex programs (hundreds
 * of megabytes) as optional, and Foundry runs the device's programs instead.
 */
export function runtimeInstallArgs(prefix: string): string[] {
  return [
    "install",
    "--no-audit",
    "--no-fund",
    "--omit=dev",
    "--omit=optional",
    // Packages already in npm's cache are used as they are: a slow registry
    // is then asked only for what this machine has never downloaded.
    "--prefer-offline",
    "--prefix",
    prefix,
  ];
}

/**
 * What the runtime installs beside the worker: its optional peers, the agent
 * SDKs at the latest release their floor range allows.
 */
export function runtimeCompanions(manifest: RuntimeManifest): {
  required: string[];
} {
  const optionalPeers = Object.entries(manifest.peerDependencies ?? {}).filter(
    ([peer]) => manifest.peerDependenciesMeta?.[peer]?.optional,
  );
  return {
    required: optionalPeers.map(([peer, range]) => `${peer}@${range}`),
  };
}

/** Keep the runtime in use and the one before it; remove older ones. */
/** The version a runtime directory holds; a reinstall adds "+<time>". */
export function runtimeVersion(directory: string): string {
  return directory.split("+")[0]!;
}

export function pruneRuntimes(
  current: string,
  previous: string | undefined,
): void {
  // Every live host pins the runtime it runs from, the draining ones too.
  const pinned = pinnedHostEntries();
  // HOME may be a symlink (/home -> /data/home). The running module's
  // entry uses its physical path; compare physical directories before deleting.
  const canonical = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const pinnedPaths = pinned.map(canonical);
  for (const entry of readdirSync(runtimeRoot())) {
    const folder = canonical(join(runtimeRoot(), entry)) + "/";
    if (pinnedPaths.some((path) => path.startsWith(folder))) continue;
    if (entry === "current" || entry === current || entry === previous)
      continue;
    rmSync(join(runtimeRoot(), entry), { recursive: true, force: true });
  }
}

function pinnedWindowsHostEntries(): string[] {
  return knownHostRoots().flatMap((root) => {
    const host = readHostIdentity(root);
    if (!host?.entry) return [];
    const process = probeWindowsProcess(host.pid);
    // An unreadable process may still be running sessions.
    return process === null || process?.startTime === host.startTime
      ? [host.entry]
      : [];
  });
}

/** Latest published version of the package, from the npm registry. */
export function latestPublishedVersion(name: string): string {
  const result = runNpm(["view", name, "version"]);
  const version = result.stdout?.trim();
  if (result.status !== 0 || !version)
    throw new Error(
      `could not read the latest version of ${name} from npm:${npmFailureDetail(result)}`,
    );
  return version;
}

/** `--from <spec>` (repeatable) overrides where the package comes from. */
function packageSpecs(args: string[]): string[] {
  const specs: string[] = [];
  for (let i = 0; i < args.length; i++)
    if (args[i] === "--from" && args[i + 1]) specs.push(args[++i]!);
  return specs;
}

/** Each attempt's limit; fetch's own 10 s limit covers only connecting. */
const releaseRequestTimeoutMs = 30_000;

/**
 * Where the server's worker comes from: its own packages, or npm when it
 * serves none.
 */
export async function serverWorkerRelease(
  serverURL: string,
  retryDelaysMs = [2000, 5000, 10_000],
  requestTimeoutMs = releaseRequestTimeoutMs,
): Promise<WorkerRelease> {
  // A dropped or timed-out connection, or a server restarting (502/503), is
  // tried again: a link that keeps the worker's socket up can still fail to
  // open a new connection for a while.
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    let failure: string;
    try {
      response = await serverFetch(`${serverURL}/api/worker/release`, {
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (response.ok) return (await response.json()) as WorkerRelease;
      failure = `HTTP ${response.status}: ${(await response.text()).trim()}`;
    } catch (error) {
      failure = networkFailure(error);
    }
    const retryable =
      !response ||
      response.status >= 500 ||
      response.status === 408 ||
      response.status === 429;
    if (!retryable || attempt >= retryDelaysMs.length)
      throw new Error(
        `could not ask ${serverURL} which worker it serves (${failure})`,
      );
    const delay = retryDelaysMs[attempt]!;
    const retry = `trying again in ${delay / 1000} s (attempt ${attempt + 2} of ${retryDelaysMs.length + 1})`;
    console.log(`Could not reach ${serverURL} (${failure}); ${retry}.`);
    recordSelfUpdateStep("checking", { detail: `${failure}; ${retry}` });
    await new Promise((done) => setTimeout(done, delay));
  }
}

/**
 * Why a request never got an answer. fetch reports only "fetch failed"; the
 * reason (DNS, refused, reset, certificate, proxy) is in its cause.
 */
export function networkFailure(error: unknown): string {
  const message = errorMessage(error);
  const cause =
    error instanceof Error
      ? (error.cause as Error & { code?: string })
      : undefined;
  if (!cause) return message;
  const detail = [cause.code, cause.message].filter(Boolean).join(" ");
  return `${message}: ${detail}`;
}

/** npm specs for a server's packages; their URLs are relative to the server. */
export function serverPackageSpecs(
  release: Extract<WorkerRelease, { source: "server" }>,
  serverURL: string,
): string[] {
  return release.packages.map((pkg) =>
    pkg.url.startsWith("/") ? `${serverURL}${pkg.url}` : pkg.url,
  );
}

function checkWindowsInstallPrerequisites(): void {
  const missing: string[] = [];
  if (Number(process.versions.node.split(".")[0]) < 22)
    missing.push("Install Node.js 22 or newer (with npm).");
  let npmAvailable = false;
  try {
    npmAvailable = runNpm(["--version"]).status === 0;
  } catch {
    // npmInvocation throws when Node's npm launcher is missing.
  }
  if (!npmAvailable)
    missing.push("Install npm using a Node.js distribution that includes it.");
  const git = spawnSync("git.exe", ["--version"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (git.status !== 0)
    missing.push("Install Git for Windows and make sure git is on PATH.");
  if (missing.length)
    throw new Error(
      "Foundry Worker cannot install on Windows yet.\n" +
        missing.map((hint) => `- ${hint}`).join("\n") +
        "\nOpen a new PowerShell window, then run the install command again.",
    );
}

export async function installCommand(args: string[]): Promise<void> {
  const serverURL = optionValue(args, "--server")?.replace(/\/+$/, "");
  if (!serverURL)
    throw new Error(
      "install needs --server <url>: copy the command from Devices → Add device.",
    );
  // One command for any machine: the worker paired with this server, in
  // whichever stack, is brought to the server's version.
  if (rerunUnderPairedStack(serverURL)) return;
  const existing = existingWorker();
  const decision = installDecision(existing, serverURL);
  if (decision === "other-server")
    throw new Error(
      `This machine's Foundry worker belongs to ${existing.serverURL}. Run \`uninstall\` first, or install another stack with FOUNDRY_STACK=<name>.`,
    );
  if (!existing.paired && !optionValue(args, "--token"))
    throw new Error(
      `This machine is not paired with ${serverURL} yet; pairing needs a one-time token. Copy the command from Devices → Add device on ${serverURL} and run it here.`,
    );
  if (process.platform === "win32" && decision === "install")
    checkWindowsInstallPrerequisites();
  const proxy = optionValue(args, "--proxy");
  if (proxy) setWorkerProxy(proxy, optionValue(args, "--no-proxy"));
  if (decision === "already-installed") {
    await updateCommand(args.filter((arg) => arg !== "--token"));
    return;
  }
  const self = ownPackage();
  // No default workspace: a new device starts with none, and the person adds
  // the folders they want from the Workspaces page.
  const workspace = optionValue(args, "--workspace");
  if (workspace) mkdirSync(workspace, { recursive: true });
  console.log(`Installing ${self.name} into ${runtimeRoot()}…`);
  let specs = packageSpecs(args);
  if (!specs.length) {
    const release = await serverWorkerRelease(serverURL);
    if (await handOffToServedBuild(release, serverURL)) return;
    specs =
      release.source === "server"
        ? serverPackageSpecs(release, serverURL)
        : [`${self.name}@${self.version}`];
  }
  const installed = currentRuntimeVersion(self.name);
  const version = handedOff(installed)
    ? installed!
    : await installDownloadedRuntime(self.name, specs);
  console.log(`Installed ${self.name} ${version}.`);
  await setup(
    [
      ...withoutOption(
        process.platform === "win32" &&
          existing.paired &&
          existing.serverURL === serverURL
          ? withoutOption(args, "--token")
          : args,
        "--from",
      ),
      ...(workspace ? ["--workspace", workspace] : []),
    ],
    {
      cliPath: currentRuntimeCli(self.name),
      macApp: process.platform === "darwin",
      ...(process.platform === "win32" ? { windowsRuntime: true } : {}),
    },
  );
  reportWorkerShim(self.name);
}

/**
 * An older Worker does not know hosts beside the original one (see
 * execution-host/rollback.ts): going back waits for them or stops them.
 */
async function guardDowngrade(
  target: string | undefined,
  current: string | undefined,
): Promise<void> {
  if (!target || !current) return;
  const blocker = downgradeBlocker(target, current);
  if (!blocker) return;
  if (process.env[stopHostsForDowngradeVariable] !== "1")
    throw new Error(blocker);
  console.log(`Stopping every execution host before going back to ${target}.`);
  await stopExecutionHost();
}

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Re-runs this command with the build the server serves when this CLI is a
 * different build (a cached npx copy of a stable URL, or the installed
 * runtime updating itself), so the newest installer does the work. Returns
 * true when that run did it.
 */
async function handOffToServedBuild(
  release: WorkerRelease,
  serverURL: string,
): Promise<boolean> {
  if (release.source !== "server") return false;
  const self = ownPackage();
  if (self.version === release.version) return false;
  // The handed-off run never hands off again.
  if (process.env.FOUNDRY_WORKER_HANDOFF === release.version) return false;
  await guardDowngrade(release.version, self.version);
  console.log(
    `Installing the worker ${release.version} that ${serverURL} serves…`,
  );
  // Straight into the runtime directory (no npx copy), then that build does
  // the rest of this command.
  const previous = currentRuntimeVersion(self.name);
  if (previous !== release.version) {
    recordSelfUpdateStep("downloading", { version: release.version });
    await installDownloadedRuntime(
      self.name,
      serverPackageSpecs(release, serverURL),
    );
  }
  const run = spawnSync(
    process.execPath,
    [currentRuntimeCli(self.name), ...process.argv.slice(2)],
    {
      env: {
        ...process.env,
        FOUNDRY_WORKER_HANDOFF: release.version,
        FOUNDRY_WORKER_PREVIOUS: previous ?? "",
      },
      stdio: "inherit",
    },
  );
  process.exitCode = run.status ?? 1;
  return true;
}

/** This run was handed the build already installed as the current runtime. */
const handedOff = (version: string | undefined) =>
  version !== undefined && process.env.FOUNDRY_WORKER_HANDOFF === version;

type StateRoots = { default: string; stacks: string };
const machineRoots: StateRoots = {
  default: defaultStateRoot,
  stacks: stackStateParent,
};

/**
 * The workers paired on this machine: their stack ("" for the default one,
 * `~/.foundry`; else a name under `~/.foundry-stacks`) and server.
 */
export function pairedStacks(
  roots: StateRoots = machineRoots,
): { stack: string; serverURL: string }[] {
  const stacks = existsSync(roots.stacks)
    ? readdirSync(roots.stacks, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => [entry.name, join(roots.stacks, entry.name)])
    : [];
  const paired: { stack: string; serverURL: string }[] = [];
  for (const [stack, root] of [["", roots.default], ...stacks]) {
    const path = join(root!, "daemon-config.json");
    if (!existsSync(path)) continue;
    const { serverURL } = JSON.parse(readFileSync(path, "utf8")) as {
      serverURL?: string;
    };
    if (serverURL) paired.push({ stack: stack!, serverURL });
  }
  return paired;
}

/** The stack whose worker is paired with `serverURL`, if any. */
export function stackPairedWith(
  serverURL: string,
  roots: StateRoots = machineRoots,
): string | undefined {
  const target = withoutTrailingSlash(serverURL);
  return pairedStacks(roots).find(
    (paired) => withoutTrailingSlash(paired.serverURL) === target,
  )?.stack;
}

/**
 * Re-runs this command under the stack whose worker is paired with
 * `serverURL`, when that is not the current one, so a command a server shows
 * works whichever stack holds its worker. Returns true when the re-run did it.
 */
function rerunUnderPairedStack(serverURL: string): boolean {
  if (process.env.FOUNDRY_STATE_ROOT?.trim()) return false;
  const paired = readDaemonConfig()?.serverURL;
  if (
    paired &&
    withoutTrailingSlash(paired) === withoutTrailingSlash(serverURL)
  )
    return false;
  const stack = stackPairedWith(serverURL);
  if (stack === undefined) return false;
  const env = { ...process.env };
  if (stack) env.FOUNDRY_STACK = stack;
  else delete env.FOUNDRY_STACK;
  const rerun = spawnSync(process.execPath, process.argv.slice(1), {
    env,
    stdio: "inherit",
  });
  process.exitCode = rerun.status ?? 1;
  return true;
}

export async function updateCommand(args: string[]): Promise<void> {
  holdSelfUpdateLock();
  // An update started from the web holds the device's update lock until here,
  // and records how it ended for the worker to report.
  try {
    await runUpdate(args);
    const exitCode = Number(process.exitCode ?? 0);
    recordSelfUpdateEnd(
      exitCode === 0
        ? { ok: true }
        : {
            ok: false,
            exitCode,
            error: `the update run that took over exited with status ${exitCode}`,
          },
    );
  } catch (error) {
    recordSelfUpdateEnd({
      ok: false,
      exitCode: 1,
      error: errorMessage(error),
    });
    throw error;
  } finally {
    releaseSelfUpdateLock();
  }
}

async function runUpdate(args: string[]): Promise<void> {
  const server = optionValue(args, "--server")?.replace(/\/+$/, "");
  if (server) {
    if (rerunUnderPairedStack(server)) return;
    // Not paired with that server here: `install` says what pairing needs.
    const paired = readDaemonConfig()?.serverURL;
    if (!paired || withoutTrailingSlash(paired) !== server)
      return installCommand(args);
  }
  const self = ownPackage();
  const current = currentRuntimeVersion(self.name);
  if (!current || !serviceInstalled())
    throw new Error(
      "This machine has no worker installed with `install`; nothing to update. A worker run from a source checkout updates with git.",
    );
  let specs = packageSpecs(args);
  let target: string | undefined;
  if (!specs.length) {
    // The worker follows its server: the packages it serves, else npm.
    recordSelfUpdateStep("checking");
    const serverURL = readDaemonConfig()?.serverURL;
    const release = serverURL
      ? await serverWorkerRelease(serverURL)
      : ({ source: "npm" } as const);
    target =
      release.source === "server"
        ? release.version
        : latestPublishedVersion(self.name);
    if (
      process.platform !== "win32" &&
      release.source === "server" &&
      (await handOffToServedBuild(release, serverURL!))
    )
      return;
    await guardDowngrade(target, current);
    // current points at installed files, not necessarily the running service.
    // A retry after installation but before restart must finish activation.
    if (target === current && !handedOff(current))
      console.log(
        `${self.name} ${current} is installed; completing service activation.`,
      );
    specs =
      release.source === "server"
        ? serverPackageSpecs(release, serverURL!)
        : [`${self.name}@${target}`];
  }
  const reuseInstalled = handedOff(current) || target === current;
  if (!reuseInstalled) recordSelfUpdateStep("downloading", { version: target });
  const windowsBefore =
    process.platform === "win32"
      ? readWindowsRuntime(runtimeRoot())
      : undefined;
  const version = reuseInstalled
    ? current
    : await installDownloadedRuntime(self.name, specs);
  const restartedAt = Date.now();
  recordSelfUpdateStep("restarting", { version });
  const host = {
    cliPath: currentRuntimeCli(self.name),
    macApp: process.platform === "darwin",
    ...(process.platform === "win32" ? { windowsRuntime: true } : {}),
  };
  const activation =
    process.platform === "win32"
      ? readWindowsRuntime(runtimeRoot())
      : undefined;
  const restarted = activation
    ? await restartWindowsWorkerRuntime(
        runtimeRoot(),
        activation.current !== windowsBefore?.current || handedOff(current)
          ? activation
          : undefined,
        async () => {
          const startedAt = Date.now();
          if (
            !(await reinstallService({
              ...host,
              cliPath: currentRuntimeCli(self.name),
            }))
          )
            throw new Error("The Windows Worker task did not restart");
          return startedAt;
        },
        (since) => awaitWorkerOnline(version, since),
        (restored, since) =>
          awaitWorkerOnline(
            currentRuntimeVersion(self.name) ?? runtimeVersion(restored),
            since,
          ),
      )
    : await reinstallService(host);
  if (activation) {
    pruneWindowsRuntimes(
      runtimeRoot(),
      activation.current,
      pinnedWindowsHostEntries,
    );
  } else if (restarted) {
    await awaitWorkerOnline(version, restartedAt);
  }
  // A handed-off run's runtime was switched by the build that handed off.
  const before =
    (handedOff(current) && process.env.FOUNDRY_WORKER_PREVIOUS) || current;
  const done =
    version === before
      ? `Reinstalled ${self.name} ${version}`
      : `Updated ${self.name} ${before} → ${version}`;
  console.log(
    restarted
      ? `${done} and restarted the worker.`
      : `${done}; start the worker as shown above.`,
  );
  reportWorkerShim(self.name);
}

/** Restart the task and commit activation only when the new owner is ready.
 * On failure, switch the launcher back before restarting the retained build. */
export async function restartWindowsWorkerRuntime(
  root: string,
  activation: ReturnType<typeof readWindowsRuntime>,
  restart: () => Promise<number>,
  waitReady: (since: number) => Promise<void>,
  waitRestored: (runtime: string, since: number) => Promise<void>,
): Promise<true> {
  try {
    await waitReady(await restart());
    return true;
  } catch (error) {
    if (
      activation?.previous &&
      rollbackWindowsRuntime(root, activation.current)
    ) {
      try {
        await waitRestored(activation.previous, await restart());
        console.error(
          `Restored Worker ${runtimeVersion(activation.previous)} after activation failed.`,
        );
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `Worker activation failed: ${errorMessage(error)}. Could not restart the retained runtime: ${errorMessage(rollbackError)}`,
        );
      }
    }
    throw error;
  }
}

async function awaitWorkerOnline(
  version: string,
  since: number,
  timeoutMs = Number(process.env.FOUNDRY_UPDATE_ONLINE_TIMEOUT_MS || 120_000),
): Promise<void> {
  recordSelfUpdateStep("restarting", {
    version,
    detail: "Waiting for the new worker to connect",
  });
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    const health = readDaemonHealth();
    const online = daemonCameOnline(version, since, health);
    if (process.platform === "win32" && online.ok && health?.runner !== "ready")
      return {
        ok: false as const,
        reason: "the execution host has not answered",
      };
    return online;
  };
  let outcome = check();
  while (!outcome.ok && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 1000));
    outcome = check();
  }
  if (!outcome.ok)
    throw new Error(
      `The worker ${version} was installed and restarted, but did not come online within ${Math.round(timeoutMs / 1000)} s: ${outcome.reason}.`,
    );
}

export async function uninstallCommand(args: string[]): Promise<void> {
  if (process.platform === "win32")
    runWindowsTask("unregister", {
      role: "Worker Update",
      root: foundryStatePath("worker-update"),
    });
  if (serviceInstalled()) uninstallService();
  await stopDaemonProcess();
  await stopExecutionHost();
  removeWorkerApp();
  if (optionEnabled(args, "--purge")) {
    removeSkillSnapshotTree(foundryStateRoot());
    console.log(
      `Removed ${foundryStateRoot()}: pairing, runtime and local records. The device stays listed on the server until removed there.`,
    );
    return;
  }
  console.log(
    "The worker is stopped and no longer starts at login. Pairing and workspaces are kept; `install` sets it up again, `uninstall --purge` removes them.",
  );
}

function withoutOption(args: string[], name: string): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      i++;
      continue;
    }
    kept.push(args[i]!);
  }
  return kept;
}
