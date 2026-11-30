import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  activateWindowsRuntime,
  readWindowsRuntime,
  rollbackWindowsRuntime,
  windowsCommandShim,
  isWindowsCommandShim,
  windowsServiceConfig,
  writeWindowsCommand,
} from "../dist/install/windows-runtime.js";
import {
  installWindowsService,
  readWindowsServiceEnvironment,
  runWindowsTask,
  windowsTaskAction,
  windowsTaskScript,
} from "../dist/install/windows-service.js";
import { foundryStatePath } from "../dist/platform/state-root.js";

const windowsRoot = String.raw`D:\Users\姓名 & Smith\.foundry`;
const systemRoot = String.raw`C:\Windows`;
const env = { SystemRoot: systemRoot };

test("Windows task action keeps Unicode and spaces and uses a hidden, waiting launcher", () => {
  const bin = windowsRoot + "\\bin";
  const action = windowsTaskAction(bin, systemRoot + "\\System32");
  assert.deepEqual(action, {
    path: String.raw`C:\Windows\System32\wscript.exe`,
    arguments: `//B //E:JScript "${bin}\\foundry-service.js"`,
  });
  const node = String.raw`C:\Program Files\工具\node.exe`;
  const script = windowsTaskScript(node, bin);
  assert.match(script, /"C:\\\\Program Files\\\\\\u5de5\\u5177\\\\node\.exe"/);
  assert.match(script, /foundry-launch\.cjs/);
  assert.match(script, /WScript\.Quit\(shell\.Run\(.*service', 0, true\)\)/);
});

test("Windows service registers, starts, queries and uninstalls the same task", () => {
  const operations = [];
  const roots = new Set();
  let state;
  const run = (command, args, options) => {
    assert.equal(
      command,
      String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
    );
    assert.deepEqual(args.slice(0, 3), [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    assert.equal(options.windowsHide, true);
    const script = Buffer.from(args[3], "base64").toString("utf16le");
    assert.match(script, /GetCurrent\(\)\.User\.Value/);
    assert.match(script, /Principal\.LogonType = 3/);
    assert.match(script, /Principal\.RunLevel = 0/);
    assert.match(script, /Triggers\.Create\(9\)/);
    assert.match(script, /\$trigger\.UserId = \$sid/);
    assert.match(script, /RestartInterval = 'PT1M'/);
    assert.match(script, /RestartCount = 10/);
    assert.match(script, /ExecutionTimeLimit = 'PT0S'/);
    assert.match(script, /StopIfGoingOnBatteries = \$false/);
    assert.match(script, /MultipleInstances = 2/);
    assert.match(script, /\$task\.Stop\(0\)/);
    const request = JSON.parse(options.env.FOUNDRY_TASK_REQUEST);
    operations.push(request.operation);
    roots.add(request.rootId);
    if (request.operation === "register") {
      assert.match(
        request.action.arguments,
        /"D:\\Users\\姓名 & Smith\\\.foundry\\bin\\foundry-service\.js"/,
      );
      state = "ready";
    }
    if (request.operation === "start") state = "running";
    if (request.operation === "unregister") state = undefined;
    return {
      status: 0,
      stdout: JSON.stringify({ name: "Foundry Worker Test", state }),
      stderr: "",
    };
  };
  const task = (operation) =>
    runWindowsTask(operation, { root: windowsRoot, env, run });
  const config = {
    args: [
      "daemon",
      "--server",
      "https://worker.example",
      "--workspace",
      String.raw`C:\工作 space`,
    ],
    env: { FOUNDRY_STACK: "test" },
    logs: {
      out: foundryStatePath("logs", "test.out"),
      err: foundryStatePath("logs", "test.err"),
    },
  };
  assert.equal(installWindowsService(config, false, task), true);
  assert.deepEqual(readWindowsServiceEnvironment(), config.env);
  assert.equal(task("status").state, "running");
  task("unregister");
  assert.equal(task("status").state, undefined);
  assert.deepEqual(operations, [
    "register",
    "start",
    "status",
    "unregister",
    "status",
  ]);
  operations.length = 0;
  assert.equal(installWindowsService(config, true, task), false);
  assert.deepEqual(operations, ["register"]);
  assert.equal(roots.size, 1);
  runWindowsTask("status", { root: windowsRoot.toLowerCase(), env, run });
  assert.equal(roots.size, 1);
  runWindowsTask("status", { root: windowsRoot + "-other", env, run });
  assert.equal(roots.size, 2);
});

test("Windows service reports Task Scheduler failures instead of treating them as absent", () => {
  assert.throws(
    () =>
      runWindowsTask("status", {
        root: windowsRoot,
        env,
        run: () => ({ status: 1, stdout: "", stderr: "Access denied" }),
      }),
    /Task Scheduler operation status failed.*Access denied/,
  );
});

test("Windows launchers follow activation and rollback and capture service logs and exit status", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "foundry 工具 space-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, "runtime");
  const bin = join(root, "bin");
  const name = "@bd777/foundry-worker";
  const prepare = (version) => {
    const staging = join(runtime, ".staging");
    const dist = join(staging, "node_modules", name, "dist");
    mkdirSync(dist, { recursive: true });
    for (const entry of ["cli.js", "foundry-cli.js"]) {
      writeFileSync(
        join(dist, entry),
        `
        console.log(JSON.stringify({ version: "${version}", entry: "${entry}", root: process.env.FOUNDRY_STATE_ROOT,
          proxy: process.env.FOUNDRY_PROXY, args: process.argv.slice(2) }));
        console.error("fixture stderr");
        if (process.argv[2] === "daemon") process.exitCode = 7;
      `,
      );
    }
    return activateWindowsRuntime(runtime, staging, version);
  };
  assert.equal(readWindowsRuntime(runtime), undefined);
  const worker = writeWindowsCommand(
    join(bin, "foundry-worker.cmd"),
    name,
    "worker",
  );
  const foundry = writeWindowsCommand(
    join(bin, "foundry.cmd"),
    name,
    "foundry",
  );
  assert.equal(readFileSync(worker, "utf8"), windowsCommandShim("worker"));
  assert.equal(readFileSync(foundry, "utf8"), windowsCommandShim("foundry"));
  assert.ok(isWindowsCommandShim(readFileSync(worker, "utf8")));
  assert.match(
    readFileSync(worker, "utf8"),
    /node\.exe "%~dp0foundry-launch\.cjs" worker %\*/,
  );

  const launch = (role, ...args) =>
    spawnSync(
      process.execPath,
      [join(bin, "foundry-launch.cjs"), role, ...args],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
  const args = ["status", "two words", "工具"];
  const active = () => JSON.parse(launch("worker", ...args).stdout);
  const first = prepare("1.2.3");
  assert.deepEqual(active(), { version: "1.2.3", entry: "cli.js", root, args });
  assert.equal(
    JSON.parse(launch("foundry", "status").stdout).entry,
    "foundry-cli.js",
  );
  assert.deepEqual(
    launch("worker", "doctor")
      .stdout.trim()
      .split("\n")
      .map((line) => JSON.parse(line).args),
    [["status"], ["doctor"]],
  );

  const second = prepare("1.2.4");
  assert.equal(active().version, "1.2.4");
  assert.equal(second.previous, first.current);
  assert.throws(
    () => activateWindowsRuntime(runtime, join(root, "missing"), "1.2.5"),
    /ENOENT/,
  );
  assert.equal(active().version, "1.2.4");
  assert.equal(rollbackWindowsRuntime(runtime, first.current), false);
  assert.equal(rollbackWindowsRuntime(runtime, second.current), true);
  assert.equal(active().version, "1.2.3");
  assert.equal(readWindowsRuntime(runtime).previous, second.current);
  assert.equal(readFileSync(worker, "utf8"), windowsCommandShim("worker"));

  const logs = {
    out: join(root, "daemon.out.log"),
    err: join(root, "daemon.err.log"),
  };
  const daemonArgs = ["daemon", "--workspace", "Two words 工具"];
  writeFileSync(
    join(bin, windowsServiceConfig),
    JSON.stringify({
      logs,
      args: daemonArgs,
      env: { FOUNDRY_PROXY: "fixture" },
    }),
  );
  assert.equal(launch("service").status, 7);
  assert.deepEqual(JSON.parse(readFileSync(logs.out, "utf8")), {
    version: "1.2.3",
    entry: "cli.js",
    root,
    proxy: "fixture",
    args: daemonArgs,
  });
  assert.equal(readFileSync(logs.err, "utf8").trim(), "fixture stderr");

  if (process.platform === "win32") {
    // Exercise the actual batch boundary without touching Task Scheduler.
    const result = spawnSync(
      process.env.ComSpec,
      ["/d", "/s", "/c", `""${worker}" status "two words""`],
      {
        windowsVerbatimArguments: true,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).args, ["status", "two words"]);
  }
});

test(
  "Task Scheduler registers, queries and removes a sign-in task for the current user",
  { skip: process.platform !== "win32", timeout: 90_000 },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "Foundry task 工具 "));
    const task = (operation) => runWindowsTask(operation, { root });
    t.after(() => {
      try {
        task("unregister");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    const { name, state } = task("register");
    assert.match(name, /^Foundry Worker S-1-.* [a-f0-9]{24}$/);
    assert.equal(state, "ready");
    const status = task("status");
    assert.equal(status.name, name);
    assert.equal(status.state, "ready");
    assert.deepEqual(task("unregister"), { name });
    assert.deepEqual(task("status"), { name });
  },
);
