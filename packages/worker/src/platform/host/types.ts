import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithoutStdio,
} from "node:child_process";

/**
 * Static host OS capabilities exposed to upper layers so callers inspect
 * capability flags rather than branching on `process.platform`.
 */
export interface PlatformCapabilities {
  readonly caseInsensitiveEnv: boolean;
  readonly caseInsensitivePaths: boolean;
  readonly hasNativeSandbox: boolean;
  readonly supportsManagedCliInstall: boolean;
  readonly supportsManagedSkillTools: boolean;
  readonly dirLinkKind: "dir" | "junction";
  readonly ipcKind: "unix" | "named_pipe";
  readonly hidesChildWindow: boolean;
  readonly pathDelimiter: ":" | ";";
}

/** One host process observed while scanning for session-owned descendants. */
export interface HostProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly executable: string;
  /** True when the process carries the marker in its env, args, or open files. */
  readonly marked: boolean;
}

/** A running process of one command: its folder and its arguments. */
export interface HostCommandProcess {
  readonly pid: number;
  /** Its current folder, when the host tells. */
  readonly cwd?: string;
  /** Its arguments, the command name first. */
  readonly args: readonly string[];
}

export interface HostOsDescriptor {
  readonly os: string;
  readonly osVersion?: string;
}

export interface RemoveTreeOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
}

/**
 * L0 host OS primitive adapter (`darwin` / `linux` / `win32`).
 *
 * Strictly passive: performs OS-level mechanics for Foundry Worker itself
 * (env lookup, executable lookup, links, private storage, process trees,
 * process listing, OS metadata) without hooking or mutating native Agent
 * behavior.
 */
export interface PlatformHost {
  readonly platform: NodeJS.Platform;
  readonly capabilities: PlatformCapabilities;

  getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined;
  userHome(env?: NodeJS.ProcessEnv, fallback?: string): string;

  resolveExecutable(
    command: string,
    env?: NodeJS.ProcessEnv,
    isFile?: (path: string) => boolean,
  ): string | undefined;
  isExecutable(path: string): boolean;

  createLink(target: string, linkPath: string, kind: "file" | "dir"): void;
  sameLinkTarget(current: string | undefined, target: string): boolean;
  removeTree(path: string, options?: RemoveTreeOptions): void;

  spawnProcessGroup(
    command: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): ChildProcessWithoutNullStreams;
  signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void;
  listMarkedProcesses(marker: string, scratch?: string): HostProcessEntry[];
  /**
   * The running processes of command (a program name such as "git") with
   * their folder and arguments; undefined where the host cannot tell.
   */
  listCommandProcesses(command: string): HostCommandProcess[] | undefined;

  osDescriptor(): HostOsDescriptor;
}
