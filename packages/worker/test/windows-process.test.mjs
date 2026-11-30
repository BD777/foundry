import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  archiveEntryTarget,
  archiveLinkTarget,
  unpackArchive,
} from "../dist/resources/archive.js";
import {
  createComputeProvider,
  windowsComputeCommand,
} from "../dist/resources/providers/compute.js";
import { probeWindowsProcess } from "../dist/platform/process/windows-identity.js";
import {
  spawnWindowsJob,
  windowsJob,
  windowsJobInvocation,
} from "../dist/platform/process/windows-job.js";

const skip = process.platform !== "win32" ? "requires Windows" : false;
const scratch = () => mkdtempSync(join(tmpdir(), "foundry-windows-job-"));

async function eventually(check, description) {
  const until = Date.now() + 12_000;
  do {
    const result = check();
    if (result) return result;
    await delay(25);
  } while (Date.now() < until);
  assert.fail(description);
}

async function compute(root, options = {}) {
  const provider = createComputeProvider({
    root,
    platform: "win32",
    settings: () => ({ allowRemoteCommands: true }),
    ...options,
  });
  return provider.open("compute", { id: "lease_test", generation: 1 });
}

function fakeLaunch({ refuse = false, gate = true } = {}) {
  const calls = [];
  let launcher;
  let holder;
  let spec;
  function launch(command, args, options) {
    const child = Object.assign(new EventEmitter(), {
      pid: 3100 + calls.length,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      connected: true,
    });
    calls.push({ command, args, options });
    const close = (code) => {
      child.emit("exit", code, null);
      child.emit("close", code, null);
    };
    if (!launcher) {
      launcher = child;
      child.send = (payload, done) => {
        spec = payload;
        done(null);
      };
      child.disconnect = () => {
        child.connected = false;
        setImmediate(() => close(1));
      };
    } else {
      holder = child;
      child.kill = () => setImmediate(() => close(1));
      child.stdin.once("finish", () =>
        setImmediate(() => {
          if (spec) {
            launcher.emit("exit", 1, null);
            launcher.emit("close", 1, null);
          }
          if (spec) close(0);
        }),
      );
      if (gate)
        setImmediate(() => {
          if (refuse) {
            child.stderr.write(
              "Windows job launcher identity no longer matches",
            );
            close(1);
          } else {
            child.stdout.write("ready\r\n");
          }
        });
    }
    return child;
  }
  return {
    calls,
    launch,
    get holder() {
      return holder;
    },
    get spec() {
      return spec;
    },
  };
}

test("Windows job opens the system helper and refuses to launch after an identity mismatch", async () => {
  if (!process.env.SystemRoot) process.env.SystemRoot = "C:\\Windows";
  const mock = fakeLaunch({ refuse: true });
  const child = spawnWindowsJob("target.exe", ["arg"], {}, false, mock.launch);
  const [error] = await once(child, "error");
  assert.match(error.message, /identity no longer matches/);
  assert.equal(mock.spec, undefined);
  assert.match(
    mock.calls[1].command,
    /System32\\WindowsPowerShell\\v1.0\\powershell\.exe$/i,
  );
  assert.equal(mock.calls[1].options.env.FOUNDRY_JOB_PID, "3100");
  assert.equal(
    mock.calls[1].options.env.FOUNDRY_JOB_ID,
    mock.calls[0].args.at(-1),
  );
  const script = Buffer.from(mock.calls[1].args.at(-1), "base64").toString(
    "utf16le",
  );
  assert.ok(
    script.indexOf("$target.Handle") <
      script.indexOf("$info.CommandLine.EndsWith"),
  );
  assert.ok(
    script.indexOf("$info.CommandLine.EndsWith") <
      script.indexOf("[FoundryJob]::Run($handle)"),
  );
  await assert.rejects(windowsJob(child).closed, /identity no longer matches/);
});

test("Windows process probe distinguishes a reused PID from an unavailable probe", () => {
  if (!process.env.SystemRoot) process.env.SystemRoot = "C:\\Windows";
  const identity = (startTime) => ({
    status: 0,
    stdout: JSON.stringify({ startTime, command: "other.exe" }),
  });
  assert.equal(probeWindowsProcess(42, () => identity("10")).startTime, "10");
  assert.equal(probeWindowsProcess(42, () => identity("11")).startTime, "11");
  assert.equal(
    probeWindowsProcess(42, () => ({ status: 3 })),
    undefined,
  );
  assert.equal(
    probeWindowsProcess(42, () => ({ status: null })),
    null,
  );
});

test("compute keeps cmd shell syntax verbatim and uses a case-insensitive ComSpec", () => {
  const line = '"C:\\My Tools\\tool.exe" "a b" & exit /b 7';
  const cmd = "C:\\Windows\\System32\\cmd.exe";
  assert.deepEqual(windowsComputeCommand(line, { COMSPEC: cmd }), {
    command: cmd,
    params: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    verbatim: true,
  });
});

test("Windows compute cancellation requests job shutdown and waits for its receipt", async () => {
  if (!process.env.SystemRoot) process.env.SystemRoot = "C:\\Windows";
  const mock = fakeLaunch();
  const session = await compute(scratch(), { windowsLaunch: mock.launch });
  const controller = new AbortController();
  const result = session.invoke(
    {
      op: "run",
      args: {
        command: 'echo "a b" & exit /b 7',
        env: { NODE_OPTIONS: "--require injected.js" },
      },
    },
    controller.signal,
  );
  await eventually(
    () => mock.spec,
    "the Windows launcher never got the command",
  );
  assert.equal(mock.spec.verbatim, true);
  assert.equal(mock.spec.args.at(-1), '"echo "a b" & exit /b 7"');
  assert.equal(mock.spec.env.NODE_OPTIONS, "--require injected.js");
  assert.equal(mock.calls[0].options.env.NODE_OPTIONS, undefined);
  controller.abort();
  assert.equal((await result).errorCode, "aborted");
  assert.equal(mock.holder.stdin.writableEnded, true);
  await session.close();
});

test("Windows compute timeout before job assignment leaves the command gated", async () => {
  if (!process.env.SystemRoot) process.env.SystemRoot = "C:\\Windows";
  const mock = fakeLaunch({ gate: false });
  const session = await compute(scratch(), { windowsLaunch: mock.launch });
  const [result] = await Promise.all([
    session.invoke(
      {
        op: "run",
        args: {
          argv: [process.execPath, "-v"],
          timeoutSec: 1,
        },
      },
      new AbortController().signal,
    ),
    delay(1100),
  ]);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.outcome.timedOut, true);
  assert.equal(result.outcome.exitCode, null);
  assert.equal(mock.spec, undefined);
  assert.equal(mock.holder.stdin.writableEnded, true);
  await session.close();
});

test("archive boundaries understand Windows drives, separators, case, and NTFS names", () => {
  const root = "C:\\Foundry\\Upload";
  const entry = (name) => archiveEntryTarget(root, name, win32);
  const link = (target) =>
    archiveLinkTarget(
      root,
      "c:\\FOUNDRY\\UPLOAD\\nested",
      "link",
      target,
      win32,
    );
  assert.equal(entry("a\\b/c.txt"), root + "\\a\\b\\c.txt");
  assert.equal(link("..\\a"), "c:\\FOUNDRY\\UPLOAD\\a");
  for (const bad of [
    "D:relative",
    "D:\\out",
    "\\\\host\\share\\x",
    "..\\escape",
    "dir\\.. \\x",
    "file:stream",
    "dir\\NUL.txt",
  ])
    assert.throws(() => entry(bad), /absolute|out of|invalid/, bad);
  for (const bad of [
    "D:relative",
    "D:\\out",
    "\\out",
    "..\\..\\Upload-other\\file",
    "..\\NUL",
  ])
    assert.throws(() => link(bad), /absolute|outside|invalid/, bad);
});

test(
  "Windows job helper refuses a live process with a different launch identity",
  { skip },
  async (t) => {
    const unrelated = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    t.after(() => unrelated.kill());
    await once(unrelated, "spawn");
    const helper = windowsJobInvocation(unrelated.pid, "reused-pid");
    const attempt = spawn(helper.command, helper.args, {
      env: helper.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let diagnostic = "";
    attempt.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostic += chunk;
    });
    const [code] = await once(attempt, "close");
    assert.notEqual(code, 0);
    assert.match(diagnostic, /launcher identity no longer matches/);
    assert.equal(unrelated.exitCode, null);
  },
);

test(
  "Windows compute preserves cmd and argv exit codes, argument boundaries and output tails",
  { skip },
  async (t) => {
    const root = scratch();
    const session = await compute(root);
    t.after(() => session.close());
    const signal = new AbortController().signal;
    const file = "spaced résumé.cjs";
    const args = "space & quote";
    const cwd = join(root, "default");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, file),
      `
    if (process.argv[2] !== ${JSON.stringify(args)}) process.exit(9);
    process.stdout.write("0123456789");
    process.stderr.write("uvwxyz");
    process.exitCode = 7;
  `,
    );
    for (const input of [
      { command: `"${process.execPath}" "${file}" "${args}"` },
      { argv: [process.execPath, file, args] },
    ]) {
      const result = await session.invoke(
        { op: "run", args: { ...input, tailBytes: 4 } },
        signal,
      );
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(JSON.parse(result.text)).filter(([key]) =>
            [
              "exitCode",
              "stdout",
              "stderr",
              "stdoutBytes",
              "stderrBytes",
              "stdoutCut",
              "stderrCut",
            ].includes(key),
          ),
        ),
        {
          exitCode: 7,
          stdout: "6789",
          stderr: "wxyz",
          stdoutBytes: 10,
          stderrBytes: 6,
          stdoutCut: true,
          stderrCut: true,
        },
      );
    }
    const absent = await session.invoke(
      { op: "run", args: { argv: [join(root, "missing.exe")] } },
      signal,
    );
    assert.equal(absent.errorCode, "command_not_found");
  },
);

function treeFixture(root) {
  const file = join(root, "tree.cjs");
  writeFileSync(
    file,
    `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const [role, dir] = process.argv.slice(2);
    if (role !== "grandchild") {
      const child = spawn(process.execPath, [__filename, role === "child" ? "grandchild" : "child", dir], {
        // Otherwise Node's own Windows job kills the direct child when the
        // background parent exits. The child still inherits Foundry's job.
        detached: role === "background",
        stdio: "ignore", windowsHide: true,
      });
      child.unref();
    }
    writeFileSync(join(dir, role + ".pid"), String(process.pid));
    if (role !== "background") setInterval(() => {}, 1000);
  `,
  );
  return file;
}

async function treePids(dir, rootRole, mode = "worker exit") {
  return eventually(() => {
    try {
      const pids = [rootRole, "child", "grandchild"].map((role) =>
        Number(readFileSync(join(dir, role + ".pid"), "utf8")),
      );
      return pids.every(Boolean) && pids;
    } catch {
      return false;
    }
  }, `${mode}: the three process generations did not start`);
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

test(
  "Windows compute stops three process generations on timeout, cancel, and lease revocation",
  { skip, timeout: 60_000 },
  async (t) => {
    const unrelated = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    t.after(() => unrelated.kill());
    await once(unrelated, "spawn");
    const root = scratch();
    const file = treeFixture(root);
    for (const mode of ["cancel", "timeout", "revoke"]) {
      const dir = scratch();
      const session = await compute(join(dir, "compute"));
      t.after(() => session.close());
      const controller = new AbortController();
      const role = mode === "revoke" ? "background" : "root";
      const run = session.invoke(
        {
          op: "run",
          args: {
            argv: [process.execPath, file, role, dir],
            timeoutSec: mode === "timeout" ? 10 : 30,
          },
        },
        controller.signal,
      );
      const pids = await Promise.race([
        treePids(dir, role, mode),
        run.then((result) => {
          // The background fixture intentionally exits while its children launch.
          if (mode !== "revoke" || result.outcome?.exitCode !== 0)
            assert.fail(
              `${mode}: compute ended before the tree started: ${JSON.stringify(result)}`,
            );
          return treePids(dir, role, mode);
        }),
      ]);
      assert.ok((mode === "revoke" ? pids.slice(1) : pids).every(running));
      if (mode === "cancel") controller.abort();
      const result = await run;
      if (mode === "timeout")
        assert.equal(result.outcome?.timedOut, true, result.error);
      if (mode === "cancel") assert.equal(result.errorCode, "aborted");
      if (mode === "revoke") {
        assert.equal(result.outcome?.exitCode, 0, result.error);
        assert.ok(pids.slice(1).every(running));
        await session.reset();
      }
      assert.ok(
        pids.every((pid) => !running(pid)),
        mode,
      );
      assert.ok(running(unrelated.pid), mode);
      await session.close();
    }
  },
);

test(
  "Windows jobs terminate after an abrupt Worker exit",
  { skip, timeout: 25_000 },
  async (t) => {
    const dir = scratch();
    const file = treeFixture(dir);
    const owner = join(dir, "owner.mjs");
    writeFileSync(
      owner,
      `
    import { spawnWindowsJob } from ${JSON.stringify(new URL("../dist/platform/process/windows-job.js", import.meta.url).href)};
    spawnWindowsJob(process.execPath, [${JSON.stringify(file)}, "root", ${JSON.stringify(dir)}], { stdio: "ignore" });
  `,
    );
    const worker = spawn(process.execPath, [owner], { stdio: "ignore" });
    t.after(() => worker.kill());
    const pids = await treePids(dir, "root");
    assert.ok(pids.every(running));
    const closed = once(worker, "close");
    worker.kill("SIGKILL");
    await closed;
    await eventually(
      () => pids.every((pid) => !running(pid)),
      "owner exit left job members running",
    );
  },
);

test(
  "Windows archive extraction refuses writes through an existing junction",
  { skip },
  async () => {
    const root = scratch();
    const outside = scratch();
    symlinkSync(outside, join(root, "via junction"), "junction");
    const tar = Buffer.alloc(2048);
    tar.write("via junction\\nested\\escape.txt");
    tar.write("0000644\0", 100);
    tar.write("00000000001\0", 124);
    tar[156] = 48;
    tar[512] = 120;
    await assert.rejects(unpackArchive(tar, "tar", root), /outside the folder/);
    assert.equal(existsSync(join(outside, "nested")), false);
  },
);
