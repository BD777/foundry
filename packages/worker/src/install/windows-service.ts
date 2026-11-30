import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, win32 } from "node:path";
import { foundryStatePath, foundryStateRoot } from "../platform/state-root.js";
import {
  writeFileAtomic,
  writePrivateJSONAtomic,
} from "../platform/storage.js";
import { redactSecrets } from "../platform/secret-redaction.js";
import { windowsEnv } from "../platform/windows.js";
import {
  windowsLauncherFile,
  windowsServiceConfig,
  writeWindowsLauncher,
} from "./windows-runtime.js";
import { ownPackage } from "./worker-identity.js";

type TaskOperation = "register" | "start" | "stop" | "status" | "unregister";
interface TaskState {
  name: string;
  state?: "unknown" | "disabled" | "queued" | "ready" | "running";
  lastResult?: number;
}

interface TaskAction {
  path: string;
  arguments: string;
}

const taskScriptName = "foundry-service.js";

export function windowsTaskAction(
  bin: string,
  system32: string,
  script = taskScriptName,
): TaskAction {
  return {
    path: win32.join(system32, "wscript.exe"),
    arguments: `//B //E:JScript "${win32.join(bin, script)}"`,
  };
}

export function windowsTaskScript(node: string, bin: string): string {
  return windowsTaskLauncher(
    node,
    win32.join(bin, windowsLauncherFile),
    "service",
  );
}

function windowsTaskLauncher(node: string, entry: string, role = ""): string {
  // WSH's Run accepts a window style and returns the child's exit code when
  // waiting. Pass paths in one environment expansion, including literal %.
  const literal = (path: string) =>
    JSON.stringify(path).replace(
      /[^\x20-\x7e]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    );
  return [
    'var shell = new ActiveXObject("WScript.Shell");',
    'var env = shell.Environment("Process");',
    `env("FOUNDRY_TASK_NODE") = ${literal(node)};`,
    `env("FOUNDRY_TASK_LAUNCHER") = ${literal(entry)};`,
    `WScript.Quit(shell.Run('"%FOUNDRY_TASK_NODE%" "%FOUNDRY_TASK_LAUNCHER%"${role ? " " + role : ""}', 0, true));`,
    "",
  ].join("\r\n");
}

const taskScript = String.raw`
$ErrorActionPreference = 'Stop'
$request = $env:FOUNDRY_TASK_REQUEST | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = 'Foundry ' + $request.role + ' ' + $sid + ' ' + $request.rootId
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
try {
  $task = $folder.GetTask($name)
} catch {
  if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
  $task = $null
}
if ($request.operation -eq 'register') {
  $definition = $scheduler.NewTask(0)
  $definition.Principal.UserId = $sid
  $definition.Principal.LogonType = 3 # TASK_LOGON_INTERACTIVE_TOKEN
  $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
  if ($request.role -eq 'Worker') {
    $definition.RegistrationInfo.Description = 'Starts Foundry Worker when this user signs in.'
    $trigger = $definition.Triggers.Create(9) # TASK_TRIGGER_LOGON
    $trigger.UserId = $sid
  }
  $settings = $definition.Settings
  $settings.ExecutionTimeLimit = 'PT0S'
  $settings.DisallowStartIfOnBatteries = $false
  $settings.StopIfGoingOnBatteries = $false
  $settings.MultipleInstances = 2 # TASK_INSTANCES_IGNORE_NEW
  if ($request.role -eq 'Worker') {
    $settings.RestartInterval = 'PT1M'
    $settings.RestartCount = 10
  }
  $action = $definition.Actions.Create(0) # TASK_ACTION_EXEC
  $action.Path = $request.action.path
  $action.Arguments = $request.action.arguments
  # TASK_CREATE_OR_UPDATE | TASK_IGNORE_REGISTRATION_TRIGGERS
  $task = $folder.RegisterTaskDefinition($name, $definition, 38, $sid, $null, 3, $null)
}
if ($task -and $request.operation -in ('stop', 'unregister')) {
  # Disable only on removal. If an update is interrupted, the task still
  # starts at the next sign-in.
  if ($request.operation -eq 'unregister') { $task.Enabled = $false }
  if ($task.GetInstances(0).Count -gt 0) { $task.Stop(0) }
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while ($task.GetInstances(0).Count -gt 0) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Foundry task did not stop' }
    Start-Sleep -Milliseconds 100
  }
  if ($request.operation -eq 'unregister') {
    $folder.DeleteTask($name, 0)
    $task = $null
  }
}
if ($request.operation -eq 'start') {
  if (!$task) { throw 'Foundry task is not installed' }
  $task.Enabled = $true
  if ($task.GetInstances(0).Count -eq 0) { $null = $task.Run($null) }
}
$result = @{ name = $name }
if ($task) {
  $result.state = @('unknown', 'disabled', 'queued', 'ready', 'running')[[int]$task.State]
  $result.lastResult = $task.LastTaskResult
}
$result | ConvertTo-Json -Compress
`;

function windowsSystem32(env: NodeJS.ProcessEnv): string {
  const root = windowsEnv(env, "SystemRoot");
  if (!root || !/^[a-z]:[\\/]/i.test(root))
    throw new Error("Windows SystemRoot must name the Windows installation");
  return win32.join(root, "System32");
}

export function runWindowsTask(
  operation: TaskOperation,
  options: {
    root?: string;
    role?: "Worker" | "Execution Host" | "Worker Update";
    env?: NodeJS.ProcessEnv;
    run?: typeof spawnSync;
  } = {},
): TaskState {
  const {
    root = foundryStateRoot(),
    role = "Worker",
    env = process.env,
    run = spawnSync,
  } = options;
  const system32 = windowsSystem32(env);
  const rootId = createHash("sha256")
    .update(win32.resolve(root).toLowerCase())
    .digest("hex")
    .slice(0, 24);
  const result = run(
    win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(taskScript, "utf16le").toString("base64"),
    ],
    {
      // The environment transports Unicode strings even without a console.
      env: {
        ...Object.fromEntries(
          Object.entries(env).filter(
            ([key]) => key.toUpperCase() !== "FOUNDRY_TASK_REQUEST",
          ),
        ),
        FOUNDRY_TASK_REQUEST: JSON.stringify({
          operation,
          rootId,
          role,
          ...(operation === "register"
            ? {
                action:
                  role === "Worker"
                    ? windowsTaskAction(win32.join(root, "bin"), system32)
                    : windowsTaskAction(root, system32, backgroundTaskScript),
              }
            : {}),
        }),
      },
      encoding: "utf8",
      windowsHide: true,
      timeout: 25_000,
    },
  );
  if (result.status !== 0)
    throw new Error(
      `Task Scheduler operation ${operation} failed for the Foundry ${role} task: ${redactSecrets(String(result.stderr || result.error?.message || result.status)).trim()}`,
    );
  return JSON.parse(String(result.stdout)) as TaskState;
}

interface WindowsServiceConfig {
  cli?: string;
  args: string[];
  env: Record<string, string>;
  logs: { out: string; err: string };
}

export function readWindowsServiceEnvironment(): Record<string, string> {
  try {
    return (
      JSON.parse(
        readFileSync(foundryStatePath("bin", windowsServiceConfig), "utf8"),
      ) as WindowsServiceConfig
    ).env;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function installWindowsService(
  config: WindowsServiceConfig,
  noStart: boolean,
  task = runWindowsTask,
): boolean {
  const bin = foundryStatePath("bin");
  writeWindowsLauncher(bin, ownPackage().name);
  writePrivateJSONAtomic(foundryStatePath("bin", windowsServiceConfig), config);
  writeFileAtomic(
    foundryStatePath("bin", taskScriptName),
    windowsTaskScript(process.execPath, bin),
  );
  const { name } = task("register");
  if (!noStart) task("start");
  console.log(`Installed Task Scheduler sign-in task: ${name}`);
  return !noStart;
}

const backgroundTaskScript = "run-task.js";

/** On-demand tasks are separate Scheduler jobs, so stopping the sign-in
 * Worker task cannot terminate the executions or the updater. */
export function startWindowsBackgroundTask(
  role: "Execution Host" | "Worker Update",
  root: string,
  args: string[],
  env: Record<string, string>,
  log: string,
  task = runWindowsTask,
): void {
  const options = { role, root };
  const { state } = task("status", options);
  if (state === "running" || state === "queued") return;
  const entry = resolve(root, "run-task.cjs");
  const config = resolve(root, "run-task.json");
  writePrivateJSONAtomic(config, { args, env, log });
  if (!state || !existsSync(entry)) {
    writeFileAtomic(
      entry,
      `const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { args, env, log } = JSON.parse(fs.readFileSync(path.join(__dirname, "run-task.json"), "utf8"));
const output = fs.openSync(log, "a");
const childEnv = { ...process.env };
for (const [name, value] of Object.entries(env)) {
  for (const key of Object.keys(childEnv))
    if (key.toUpperCase() === name.toUpperCase()) delete childEnv[key];
  childEnv[name] = value;
}
const result = spawnSync(process.execPath, args, {
  env: childEnv,
  cwd: __dirname,
  windowsHide: true,
  stdio: ["ignore", output, output],
});
if (result.error) fs.writeSync(output, result.error.message + "\\n");
process.exitCode = result.status ?? 1;
`,
    );
    writeFileAtomic(
      resolve(root, backgroundTaskScript),
      windowsTaskLauncher(process.execPath, entry),
    );
    task("register", options);
  }
  task("start", options);
}
