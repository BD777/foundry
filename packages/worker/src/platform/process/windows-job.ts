import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsEnv } from "../windows.js";

export function windowsPowerShell(script: string): [string, string[]] {
  const root = windowsEnv(process.env, "SystemRoot");
  if (!root || !/^[a-z]:[\\/]/i.test(root))
    throw new Error("Windows SystemRoot must name the Windows installation");
  return [
    win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
  ];
}

// The holder stays outside the job and owns its only handle. The launcher
// waits on Node IPC until the holder assigns it, so the target and everything
// it spawns inherit membership from the first instruction.
const jobScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;

public static class FoundryJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        // IO_COUNTERS and the four size_t fields that follow it.
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static void Run(IntPtr process) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        try {
            var limits = new Limits { Flags = 0x2000 }; // KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))) ||
                !AssignProcessToJobObject(job, process)) throw new Win32Exception();

            Console.WriteLine("ready");
            Console.Out.Flush();
            // Closing the owner's pipe (also on owner crash) stops the job.
            var eof = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
            while (!eof.Wait(100)) {
                if (ActiveProcesses(job) == 0) return;
            }
            if (!TerminateJobObject(job, 1)) throw new Win32Exception();
            var until = System.Diagnostics.Stopwatch.StartNew();
            while (true) {
                if (ActiveProcesses(job) == 0) return;
                if (until.ElapsedMilliseconds >= 5000) throw new TimeoutException("Windows job did not empty");
                Thread.Sleep(10);
            }
        } finally {
            CloseHandle(job);
        }
    }

    private static uint ActiveProcesses(IntPtr job) {
        Accounting counts;
        if (!QueryInformationJobObject(job, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
            throw new Win32Exception();
        return counts.ActiveProcesses;
    }
}
'@
$targetPid = [int]$env:FOUNDRY_JOB_PID
$target = [Diagnostics.Process]::GetProcessById($targetPid)
try {
    # Hold the process handle before checking its unique launch identity.
    # That handle pins this process object even if it exits during the check.
    $handle = $target.Handle
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $targetPid"
    if ($target.HasExited -or !$info.CommandLine -or
        !$info.CommandLine.EndsWith(' ' + $env:FOUNDRY_JOB_ID, [StringComparison]::Ordinal)) {
        throw 'Windows job launcher identity no longer matches'
    }
    [FoundryJob]::Run($handle)
} finally {
    $target.Dispose()
}
`;

export function windowsJobInvocation(pid: number, identity: string) {
  const [command, args] = windowsPowerShell(jobScript);
  return {
    command,
    args,
    env: {
      ...process.env,
      FOUNDRY_JOB_PID: String(pid),
      FOUNDRY_JOB_ID: identity,
    },
  };
}

export interface WindowsJobCommand {
  command: string;
  args: string[];
  verbatim?: boolean;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  shell?: boolean | string;
  argv0?: string;
}

interface WindowsJob {
  pid: number | undefined;
  stop(): void;
  closed: Promise<void>;
}

const jobs = new WeakMap<ChildProcess, WindowsJob>();

export function windowsJob(child: ChildProcess): WindowsJob | undefined {
  return jobs.get(child);
}

/** Spawn with ordinary ChildProcess streams and with separate job ownership. */
export function spawnWindowsJob(
  command: string,
  args: string[],
  options: SpawnOptions,
  keepBackground = false,
  launch: typeof spawn = spawn,
): ChildProcess {
  const stdio = options.stdio ?? "pipe";
  const streams = Array.isArray(stdio) ? [...stdio] : [stdio, stdio, stdio];
  if (streams.slice(3).some((stream) => stream != null))
    throw new Error(
      "Windows job launch supports only stdin, stdout and stderr",
    );
  const spec: WindowsJobCommand = {
    command,
    args,
    verbatim: options.windowsVerbatimArguments,
    cwd:
      typeof options.cwd === "string" || options.cwd === undefined
        ? options.cwd
        : fileURLToPath(options.cwd),
    env: options.env ?? process.env,
    shell: options.shell,
    argv0: options.argv0,
  };
  const identity = randomUUID();
  // Validate the system helper path before creating the gated launcher.
  const invocation = windowsJobInvocation(0, identity);
  const bootstrapEnv = { ...process.env };
  for (const key of Object.keys(bootstrapEnv)) {
    if (/^(NODE_OPTIONS|NODE_PATH|NODE_CHANNEL_.+)$/i.test(key))
      delete bootstrapEnv[key];
  }
  const child = launch(
    process.execPath,
    [
      fileURLToPath(new URL("./process-group-child.js", import.meta.url)),
      "--windows-job",
      identity,
    ],
    {
      signal: options.signal,
      timeout: options.timeout,
      killSignal: options.killSignal,
      windowsHide: true,
      env: bootstrapEnv,
      detached: false,
      stdio: [streams[0], streams[1], streams[2], "ipc"],
      windowsVerbatimArguments: false,
    },
  );
  if (!child.pid) return child; // Node will emit the spawn error.

  const holder = launch(invocation.command, invocation.args, {
    env: { ...invocation.env, FOUNDRY_JOB_PID: String(child.pid) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let ready = false;
  let stopping = false;
  let diagnostic = "";
  let output = "";
  holder.stdin!.on("error", () => undefined); // EOF can race a failed helper.
  holder.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-4096);
  });

  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    holder.stdin!.end();
    if (!ready) {
      if (child.connected) child.disconnect();
      holder.kill();
    }
  };

  const startupError = (message: string): void => {
    if (stopping) return;
    stop();
    child.emit("error", new Error(message));
  };

  holder.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    if (ready || stopping) return;
    output = (output + chunk).slice(-4096);
    if (!/(?:^|\r?\n)ready\r?\n/.test(output)) return;
    ready = true;
    child.send(spec, (error) => {
      if (error) startupError(error.message);
    });
  });

  const closed = new Promise<void>((resolve, reject) => {
    holder.once("error", (error) => {
      startupError(`Windows job helper did not start: ${error.message}`);
      reject(error);
    });
    holder.once("close", (code) => {
      if (code === 0 || (!ready && stopping)) {
        resolve();
        return;
      }
      const error = new Error(
        diagnostic.trim() || `Windows job helper exited with code ${code}`,
      );
      if (!ready) startupError(error.message);
      reject(error);
    });
  });
  // Consumers that need an exit receipt await closed explicitly.
  void closed.catch(() => undefined);
  jobs.set(child, { pid: holder.pid, stop, closed });

  child.once("message", (message: { message: string; code?: string }) => {
    stop();
    child.emit(
      "error",
      Object.assign(new Error(message.message), { code: message.code }),
    );
  });
  child.once("exit", (_code, signal) => {
    if (!keepBackground || !ready || signal) stop();
  });
  child.once("error", stop);
  return child;
}
