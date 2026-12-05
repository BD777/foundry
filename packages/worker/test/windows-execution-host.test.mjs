import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { daemonMessageTypes as messages } from "@bd777/foundry-protocol";
import { ExecutionHostClient } from "../dist/execution-host/client.js";
import { executionHostPaths } from "../dist/execution-host/paths.js";
import { currentPlatformHost } from "../dist/platform/host/index.js";
import {
  generationRoot,
  knownHostRoots,
} from "../dist/execution-host/roots.js";
import { runtimeStamp } from "../dist/execution-host/service.js";
import {
  startWindowsBackgroundTask,
  installWindowsService,
  runWindowsTask,
} from "../dist/install/windows-service.js";
import {
  activateWindowsRuntime,
  readWindowsRuntime,
} from "../dist/install/windows-runtime.js";
import { restartWindowsWorkerRuntime } from "../dist/install/worker-install.js";
import { readWorkerUpdateStatus } from "../dist/install/self-update-status.js";
import { writeDaemonConfig } from "../dist/platform/config.js";
import { processIdentity } from "../dist/platform/process/agent-processes.js";
import { windowsPowerShell } from "../dist/platform/process/windows-job.js";
import { initWorkspace } from "../dist/workspace/workspaces.js";

const packageName = "@bd777/foundry-worker";

test("Windows pipe names key off the user SID, normalized stack and host root", () => {
  const home = String.raw`C:\Users\Test User`;
  const root = home + String.raw`\.foundry\execution-host`;
  const sid = "S-1-5-21-123-456-789-1001";
  const paths = executionHostPaths(root, "win32", sid);
  assert.match(paths.socket, /^\\\\\.\\pipe\\foundry-execution-[a-f0-9]{32}$/);
  assert.equal(
    executionHostPaths(root.toUpperCase(), "win32", sid).socket,
    paths.socket,
  );
  assert.notEqual(
    executionHostPaths(root, "win32", "S-1-5-21-123-456-789-1002").socket,
    paths.socket,
  );
  assert.notEqual(
    executionHostPaths(root + "-next", "win32", sid).socket,
    paths.socket,
  );
  assert.notEqual(
    executionHostPaths(root.replace(".foundry", ".foundry-dev"), "win32", sid)
      .socket,
    paths.socket,
  );
});

test("starting a running Windows execution task preserves its pinned entry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "task-sequence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ["old-entry.js"];
  const log = join(root, "task.log");
  const operations = [];
  let state;
  const task = (operation, options) => {
    operations.push(operation);
    assert.deepEqual(options, { root, role: "Execution Host" });
    if (operation === "start") state = "running";
    return { state };
  };
  startWindowsBackgroundTask("Execution Host", root, args, {}, log, task);
  startWindowsBackgroundTask(
    "Execution Host",
    root,
    ["new-entry.js"],
    {},
    log,
    task,
  );
  assert.deepEqual(operations, ["status", "register", "start", "status"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, "run-task.json"), "utf8")).args,
    args,
  );
});

test("activation switches back before restarting the retained Windows runtime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "runtime-sequence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const activate = (version) => {
    const staging = mkdtempSync(join(root, ".staging-"));
    return activateWindowsRuntime(root, staging, version);
  };
  const old = activate("1.0.0");
  const next = activate("2.0.0");
  const events = [];
  await assert.rejects(
    restartWindowsWorkerRuntime(
      root,
      next,
      async () => events.push(readWindowsRuntime(root).current),
      async (since) => {
        events.push(since);
        throw new Error("new host failed readiness");
      },
      async (restored, since) => events.push(restored, since),
    ),
    /new host failed readiness/,
  );
  assert.deepEqual(events, [next.current, 1, old.current, old.current, 3]);
  assert.equal(readWindowsRuntime(root).current, old.current);
});

async function until(description, check, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await pause(250);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function fixturePackage(source, version, { broken = false } = {}) {
  const root = join(source, "package");
  mkdirSync(root, { recursive: true });
  cpSync(
    fileURLToPath(new URL("../dist", import.meta.url)),
    join(root, "dist"),
    { recursive: true },
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: packageName, version, type: "module" }),
  );
  if (broken) {
    writeFileSync(
      join(root, "dist", "execution-host", "main.js"),
      "process.exitCode = 99;\n",
    );
  }
  // Only the provider is replaced. The real daemon, task launcher, fleet,
  // claim store, transport, process-tree supervisor and update remain in use.
  writeFileSync(
    join(root, "dist", "daemon", "session-run.js"),
    `
import { once } from "node:events";
import { join } from "node:path";
import { spawnAgentProcess } from "../platform/process/agent-processes.js";
import { ownPackage } from "../install/worker-identity.js";
export async function runAgentSession(serverURL, workspace, transport, { session }) {
  const info = join(workspace, session.id + ".started");
  const release = join(workspace, session.id + ".release");
  const child = spawnAgentProcess(process.execPath, ["-e",
    "const fs=require('node:fs');fs.writeFileSync(process.argv[1],String(process.pid));const timer=setInterval(()=>{if(fs.existsSync(process.argv[2]))clearInterval(timer)},100);",
    info, release], { stdio: "ignore", windowsHide: true });
  const [code] = await once(child, "exit");
  if (code !== 0) throw new Error("Fake Node agent stopped early");
  transport.send("session_completed", { sessionId: session.id, inputId: session.input.id, response: ownPackage().version });
}
`,
  );
  return root;
}

const foreignPipeProbe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class FoundryForeignPipeProbe {
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool LogonUser(string user, string domain, string password, int kind, int provider, out IntPtr token);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    public static void Verify(string name, string password, string pipe) {
        IntPtr token;
        if (!LogonUser(name, ".", password, 2, 0, out token)) throw new Win32Exception();
        try {
            using (var identity = WindowsIdentity.Impersonate(token))
            using (var client = new NamedPipeClientStream(".", pipe, PipeDirection.In,
                PipeOptions.None, TokenImpersonationLevel.Identification)) {
                try { client.Connect(3000); }
                catch (UnauthorizedAccessException) { return; }
                throw new IOException("Another local user opened the execution pipe");
            }
        } finally { CloseHandle(token); }
    }
}
'@
$name = 'Fdy' + [Guid]::NewGuid().ToString('N').Substring(0, 15)
$password = 'Ab#1' + [Guid]::NewGuid().ToString('N')
$secure = [Security.SecureString]::new()
foreach ($char in $password.ToCharArray()) { $secure.AppendChar($char) }
$null = New-LocalUser -Name $name -Password $secure
try { [FoundryForeignPipeProbe]::Verify($name, $password, $env:FOUNDRY_TEST_PIPE) }
finally { Remove-LocalUser -Name $name }
`;

test(
  "Windows Worker keeps an active session through a Server update, uses the new host, and rolls back on runner failure",
  {
    skip:
      process.platform !== "win32" &&
      "requires a real Windows pipe and Task Scheduler",
    timeout: 420_000,
  },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "worker-rollover-"));
    const state = join(tmp, "state");
    const runtime = join(state, "runtime");
    const workspace = join(tmp, "workspace");
    const task = (op, options) =>
      runWindowsTask(op, { root: state, ...options });
    const previousRoot = process.env.FOUNDRY_STATE_ROOT;
    process.env.FOUNDRY_STATE_ROOT = state;
    // The fixture tarballs have no npm dependencies. Load the checkout's
    // already installed deps through a junction shared by all three runtimes.
    mkdirSync(runtime, { recursive: true });
    const dependencies = fileURLToPath(
      new URL("../node_modules", import.meta.url),
    );
    const installed = join(runtime, "node_modules");
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    for (const name of Object.keys(manifest.dependencies)) {
      const link = join(installed, name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(realpathSync(join(dependencies, name)), link, "junction");
      assert.ok(existsSync(join(link, "package.json")), name);
    }
    const staged = join(runtime, ".staging-initial");
    const initialPackage = join(staged, "node_modules", packageName);
    const fixture = fixturePackage(join(tmp, "first"), "1.0.0");
    mkdirSync(dirname(initialPackage), { recursive: true });
    cpSync(fixture, initialPackage, { recursive: true });
    const initial = activateWindowsRuntime(runtime, staged, "1.0.0");
    const staleRuntime = join(runtime, "0.9.0+abandoned");
    mkdirSync(staleRuntime);
    let release;
    const server = createServer((req, res) => {
      if (req.url === "/api/worker/release") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            source: "server",
            version: release.version,
            packages: [{ url: "/fixture.tgz" }],
          }),
        );
      } else if (req.url === "/fixture.tgz") {
        res.end(readFileSync(release.tar));
      } else {
        res.writeHead(404).end();
      }
    });
    const ws = new WebSocketServer({ server });
    const clients = [];
    const completions = new Map();
    ws.on("connection", (socket) => {
      const pieces = new Map();
      socket.on("error", () => {});
      socket.on("message", (data) => {
        let envelope = JSON.parse(String(data));
        if (envelope.type === messages.replyChunk) {
          const { id, seq, last, data } = envelope.payload;
          const chunks = pieces.get(id) ?? [];
          chunks[seq] = data;
          socket.send(
            JSON.stringify({
              type: messages.ack,
              id,
              payload: { replyChunkSeq: seq },
            }),
          );
          if (!last) {
            pieces.set(id, chunks);
            return;
          }
          envelope = JSON.parse(chunks.join(""));
          pieces.delete(id);
        }
        if (envelope.type === messages.hello) {
          clients.push({
            socket,
            workspaceId: envelope.payload.workspace?.id,
            replies: new Map(),
          });
          socket.send(
            JSON.stringify({
              type: messages.registered,
              id: envelope.id,
              payload: {},
            }),
          );
        }
        if (envelope.type === messages.sessionCompleted) {
          completions.set(envelope.payload.sessionId, envelope.payload);
          socket.send(JSON.stringify({ type: messages.ack, id: envelope.id }));
        }
        if (envelope.id)
          clients
            .find((entry) => entry.socket === socket)
            ?.replies.set(envelope.id, envelope);
      });
    });
    let ready;
    let failure;
    let failedCli;
    t.after(async () => {
      failedCli?.kill();
      ready?.close();
      for (const client of ws.clients) client.terminate();
      ws.close();
      await new Promise((done) => server.close(done));
      const cleanupFailures = [];
      try {
        // Task Scheduler may stop the launcher while a child still holds
        // the fixture's cwd. The real uninstaller also stops recorded owners.
        const installer = new URL(
          "../dist/install/worker-install.js",
          import.meta.url,
        ).href;
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { uninstallCommand } from ${JSON.stringify(installer)}; await uninstallCommand([]);`,
          ],
          { env: process.env, timeout: 50_000, windowsHide: true },
        );
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (failure || cleanupFailures.length) {
        for (const log of [
          ...knownHostRoots().map((root) => join(root, "service.log")),
          ...["daemon.err.log", "daemon.out.log", "self-update.log"].map(
            (name) => join(state, "logs", name),
          ),
        ]) {
          if (existsSync(log))
            console.error(log, readFileSync(log, "utf8").slice(-5_000));
        }
      }
      process.env.FOUNDRY_STATE_ROOT = previousRoot;
      currentPlatformHost.removeTree(tmp);
      if (cleanupFailures.length)
        throw new AggregateError(
          cleanupFailures,
          "Could not remove all fixture tasks",
        );
    });

    try {
      for (const version of ["2.0.0", "3.0.0"]) {
        const source = join(tmp, version);
        fixturePackage(source, version, { broken: version === "3.0.0" });
        execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), [
          "-czf",
          join(tmp, version + ".tgz"),
          "-C",
          source,
          "package",
        ]);
      }
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const serverURL = `http://127.0.0.1:${server.address().port}`;
      initWorkspace(workspace);
      writeDaemonConfig({
        serverURL,
        workspacePath: workspace,
        deviceCredential: "fixture-credential",
        pairedAt: new Date().toISOString(),
      });
      mkdirSync(join(state, "logs"));
      installWindowsService(
        {
          args: ["daemon", "--server", serverURL, "--workspace", workspace],
          env: {},
          logs: {
            out: join(state, "logs", "daemon.out.log"),
            err: join(state, "logs", "daemon.err.log"),
          },
        },
        false,
        task,
      );

      const runner = (version, directory) => {
        const entry = join(
          runtime,
          directory,
          "node_modules",
          packageName,
          "dist",
          "execution-host",
          "main.js",
        );
        const root = generationRoot(runtimeStamp(realpathSync(entry)));
        const { socket, token } = executionHostPaths(root);
        return { socket, token, entry, version };
      };
      const run = async (client, id) => {
        assert.ok(client.workspaceId);
        client.socket.send(
          JSON.stringify({
            type: messages.runSession,
            id,
            payload: {
              session: {
                id,
                workspaceId: client.workspaceId,
                threadId: id,
                provider: "codex",
                source: "chat",
                status: "running",
                input: {
                  id: id + "-input",
                  prompt: "fixture",
                  attachments: [],
                },
              },
            },
          }),
        );
        const started = join(workspace, id + ".started");
        return until(
          id + " to start",
          () => existsSync(started) && Number(readFileSync(started, "utf8")),
        );
      };
      const first = await until(
        "initial Worker registration",
        () => clients[0],
      );
      const old = runner("1.0.0", initial.current);
      const bad = new ExecutionHostClient(old.socket, "wrong-token", serverURL);
      await assert.rejects(bad.open(), /authentication failed/);
      bad.close();
      if (process.env.CI) {
        const [command, args] = windowsPowerShell(foreignPipeProbe);
        execFileSync(command, args, {
          env: {
            ...process.env,
            PSModulePath: join(
              process.env.SystemRoot,
              "System32",
              "WindowsPowerShell",
              "v1.0",
              "Modules",
            ),
            FOUNDRY_TEST_PIPE: old.socket.split("\\").at(-1),
          },
          timeout: 30_000,
          windowsHide: true,
        });
      }
      const oldPid = await run(first, "old-session");
      const oldAgent = processIdentity(oldPid);
      assert.ok(oldAgent);

      release = { version: "2.0.0", tar: join(tmp, "2.0.0.tgz") };
      first.socket.send(
        JSON.stringify({ type: messages.updateWorker, id: "update" }),
      );
      const response = await until(
        "server-triggered update acknowledgement",
        () => first.replies.get("update"),
      );
      assert.equal(response.type, messages.workerUpdateStarted);
      assert.equal(response.payload.error, undefined);
      const second = await until("updated Worker registration", () =>
        clients.findLast((client) => client.socket !== first.socket),
      );
      await until("update to report success", () => {
        const status = readWorkerUpdateStatus();
        if (status.state === "failed") throw new Error(status.error);
        return status.state === "succeeded";
      });
      const upgraded = readWindowsRuntime(runtime);
      assert.equal(upgraded.previous, initial.current);
      assert.match(upgraded.current, /^2\.0\.0\+/);
      assert.ok(existsSync(join(runtime, upgraded.current)));
      assert.ok(existsSync(join(runtime, upgraded.previous)));
      assert.equal(existsSync(staleRuntime), false);
      assert.equal(processIdentity(oldPid)?.startTime, oldAgent.startTime);
      assert.equal(completions.has("old-session"), false);
      const newer = runner("2.0.0", upgraded.current);
      assert.notEqual(newer.socket, old.socket);
      await run(second, "new-session");
      writeFileSync(join(workspace, "new-session.release"), "");
      assert.equal(
        (
          await until("new session completion", () =>
            completions.get("new-session"),
          )
        ).response,
        newer.version,
      );

      // Install a Worker whose daemon starts but whose host exits before
      // answering. The updater must roll back even though the daemon registers.
      mkdirSync(staleRuntime);
      const cli = join(
        runtime,
        upgraded.current,
        "node_modules",
        packageName,
        "dist",
        "cli.js",
      );
      failedCli = spawn(
        process.execPath,
        [cli, "update", "--from", join(tmp, "3.0.0.tgz")],
        {
          env: { ...process.env, FOUNDRY_UPDATE_ONLINE_TIMEOUT_MS: "33000" },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let output = "";
      failedCli.stdout.on("data", (data) => (output += data));
      failedCli.stderr.on("data", (data) => (output += data));
      const [exit] = await once(failedCli, "close");
      assert.equal(exit, 1, output);
      assert.match(output, /Restored Worker 2\.0\.0/);
      assert.equal(readWindowsRuntime(runtime).current, upgraded.current);
      assert.ok(existsSync(staleRuntime));
      assert.equal(processIdentity(oldPid)?.startTime, oldAgent.startTime);
      writeFileSync(join(workspace, "old-session.release"), "");
      assert.equal(
        (
          await until("old session completion", () =>
            completions.get("old-session"),
          )
        ).response,
        old.version,
      );
      ready = new ExecutionHostClient(
        newer.socket,
        readFileSync(newer.token, "utf8").trim(),
        serverURL,
      );
      await assert.rejects(ready.open(), /Another live worker/);
    } catch (error) {
      failure = error;
      throw error;
    }
  },
);
