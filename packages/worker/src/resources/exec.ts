// Bounded, asynchronous program runs for detectors: capped output and
// the process group killed on timeout or abort where supported, so a hung
// tool never blocks the worker's event loop or outlives its detector.

import { spawn } from "node:child_process";
import { basename } from "node:path";
import { findOnPath } from "../platform/executable-path.js";
import { signalChildGroup } from "../platform/process/process-group.js";
import { isWindowsShim, windowsShimInvocation } from "../platform/windows.js";
import { currentOp } from "../platform/slow-ops.js";

export { findOnPath, isExecutableFile } from "../platform/executable-path.js";

export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  /** Bytes of stdout and of stderr kept; the rest is dropped. */
  maxOutputBytes?: number;
}

export interface ExecResult {
  /** The exit code; null when killed or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The program does not exist. */
  missing: boolean;
}

const defaultTimeoutMs = 3000;
const defaultMaxOutputBytes = 1 << 20;

export function execBounded(
  command: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const endWait = currentOp()?.begin(`child process ${basename(command)}`);
  const run = runBounded(command, args, options);
  if (endWait) void run.then(endWait, endWait);
  return run;
}

function runBounded(
  command: string,
  args: string[],
  options: ExecOptions,
): Promise<ExecResult> {
  const maxOutput = options.maxOutputBytes ?? defaultMaxOutputBytes;
  return new Promise((resolveRun) => {
    if (options.signal?.aborted) {
      resolveRun({
        code: null,
        stdout: "",
        stderr: "aborted",
        timedOut: true,
        missing: false,
      });
      return;
    }
    const env = options.env ?? process.env;
    let invocation;
    try {
      if (process.platform === "win32") {
        const resolved = findOnPath(command, env);
        if (resolved) {
          command = resolved;
          if (isWindowsShim(command))
            invocation = windowsShimInvocation(command, args, env);
        }
      }
    } catch (error) {
      resolveRun({
        code: null,
        stdout: "",
        stderr: String(error),
        timedOut: false,
        missing: false,
      });
      return;
    }
    const child = spawn(
      invocation?.command ?? command,
      invocation?.args ?? args,
      {
        env: invocation?.env ?? env,
        windowsVerbatimArguments: invocation?.windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: options.windowsHide ?? true,
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxOutput) return;
      stdout.push(chunk.subarray(0, maxOutput - stdoutBytes));
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxOutput) return;
      stderr.push(chunk.subarray(0, maxOutput - stderrBytes));
      stderrBytes += chunk.length;
    });
    const kill = (): void => {
      timedOut = true;
      signalChildGroup(child, "SIGKILL");
    };
    const timer = setTimeout(kill, options.timeoutMs ?? defaultTimeoutMs);
    timer.unref();
    options.signal?.addEventListener("abort", kill, { once: true });
    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      resolveRun(result);
    };
    child.once("error", (error: NodeJS.ErrnoException) =>
      finish({
        code: null,
        stdout: "",
        stderr: error.message,
        timedOut: false,
        missing: error.code === "ENOENT",
      }),
    );
    child.once("close", (code) =>
      finish({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        missing: false,
      }),
    );
  });
}

/** The first line of a program's output, trimmed. */
export function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}
