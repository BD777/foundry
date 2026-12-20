// Reusable hermetic Foundry stack for deterministic full-stack CI & E2E tests.
//
// Starts a real `foundry-server` binary (isolated temp DB, FOUNDRY_INTEGRATIONS=off,
// optionally serving built Web static assets via FOUNDRY_WEB_DIST) and a real
// `foundry-worker` daemon wired to the stand-in `fake-claude-code.cjs` CLI.
// Owns every process it launches and cleans up both process trees and execution
// hosts on teardown without touching real user state.
import {
  removeSkillSnapshotTree,
  setDirectoryWriteAccess,
} from "../../packages/worker/dist/skills/skill-snapshot-permissions.js";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { stopExecutionHosts } from "./execution-host-topology.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultFakeClaudeSource = join(
  repo,
  "scripts/fixtures/fake-claude-code.cjs",
);
const defaultWorkerCLI = join(repo, "packages/worker/dist/cli.js");

export const ACTIVE_SESSION_STATUSES = new Set([
  "queued",
  "running",
  "blocked",
]);
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Polls `read()` until `matches(value)` holds, or fails with the last value. */
export async function until(read, matches, timeoutMs, what, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `${what} within ${timeoutMs}ms; last value ${JSON.stringify(value)?.slice(0, 300)}`,
      );
    }
    await sleep(intervalMs);
  }
}

export async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

export function readLockPid(stateRoot) {
  try {
    return Number(readFileSync(join(stateRoot, "daemon.lock"), "utf8").trim());
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function descendants(pid) {
  let listed;
  try {
    listed = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  return listed
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .flatMap((child) => [child, ...descendants(child)]);
}

/** Kills a process this stack started along with its descendants. */
export function killTree(pid) {
  for (const victim of [...descendants(pid), pid]) {
    try {
      process.kill(victim, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

export class HermeticStack {
  constructor({
    serverBinary,
    workerCLI = defaultWorkerCLI,
    webDistDir = "",
    fakeClaudeSource = defaultFakeClaudeSource,
    ownerUsername = "ci-owner",
    profile = "claude_local",
    prefix = "foundry-hermetic-",
  }) {
    check(serverBinary, "HermeticStack requires serverBinary");
    this.serverBinary = resolve(serverBinary);
    this.workerCLI = resolve(workerCLI);
    this.webDistDir = webDistDir ? resolve(webDistDir) : "";
    this.fakeClaudeSource = resolve(fakeClaudeSource);
    this.ownerUsername = ownerUsername;
    this.profile = profile;

    check(
      existsSync(this.serverBinary),
      `missing server binary: ${this.serverBinary}`,
    );
    check(
      existsSync(this.workerCLI),
      `missing worker CLI: ${this.workerCLI}; build Worker first`,
    );
    if (this.webDistDir) {
      check(
        existsSync(join(this.webDistDir, "index.html")),
        `missing built Web dist at ${this.webDistDir}; build Web first`,
      );
    }

    this.root = mkdtempSync(join(tmpdir(), prefix));
    this.home = join(this.root, "home");
    this.state = join(this.root, "state");
    this.workspace = join(this.root, "workspace");
    this.logs = join(this.root, "logs");
    this.database = join(this.root, "data", "foundry.db");
    // Keep the fake CLI under its own prefix beside `state` so the sandbox's
    // executableReadRoots (dirname of `bin`) does not overlap FOUNDRY_STATE_ROOT.
    this.claudeBin = join(this.root, "cli", "bin", "claude");
    this.password = randomBytes(18).toString("base64url");
    this.server = undefined;
    this.worker = undefined;
    this.credential = undefined;
    this.cookie = undefined;
    this.deviceId = undefined;
    this.leaked = undefined;
  }

  async init() {
    this.port = await freePort();
    this.base = `http://127.0.0.1:${this.port}`;
    for (const directory of [
      this.home,
      this.state,
      this.workspace,
      this.logs,
      join(this.root, "data"),
      join(this.root, "cli", "bin"),
    ]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    copyFileSync(this.fakeClaudeSource, this.claudeBin);
    chmodSync(this.claudeBin, 0o755);
  }

  serverEnv() {
    const env = {
      PATH: process.env.PATH,
      HOME: this.home,
      PORT: String(this.port),
      FOUNDRY_HOST: "127.0.0.1",
      FOUNDRY_DB_PATH: this.database,
      FOUNDRY_DEMO_SEED: "0",
      FOUNDRY_WEB_ORIGIN: this.base,
      FOUNDRY_INTEGRATIONS: "off",
    };
    if (this.webDistDir) {
      env.FOUNDRY_WEB_DIST = this.webDistDir;
    }
    return env;
  }

  workerEnv() {
    return {
      PATH: process.env.PATH,
      HOME: this.home,
      FOUNDRY_STATE_ROOT: this.state,
      FOUNDRY_CLAUDE_BIN: this.claudeBin,
    };
  }

  spawnLogged(name, command, args, env) {
    const fd = openSync(join(this.logs, `${name}.log`), "a");
    try {
      return spawn(command, args, {
        cwd: this.root,
        env,
        stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
  }

  serverRunning() {
    return (
      this.server !== undefined &&
      this.server.exitCode === null &&
      this.server.signalCode === null
    );
  }

  workerRunning() {
    return (
      this.worker !== undefined &&
      this.worker.exitCode === null &&
      this.worker.signalCode === null
    );
  }

  async healthy() {
    try {
      return (await fetch(`${this.base}/healthz`)).ok;
    } catch {
      return false;
    }
  }

  async startServer() {
    this.server = this.spawnLogged(
      "server",
      this.serverBinary,
      [],
      this.serverEnv(),
    );
    await until(
      () => this.healthy(),
      (ok) => ok,
      60_000,
      "the Server did not become healthy",
    );
  }

  async stopServer() {
    const server = this.server;
    const exited = once(server, "exit");
    const escalate = setTimeout(() => server.kill("SIGKILL"), 20_000);
    server.kill("SIGTERM");
    await exited;
    clearTimeout(escalate);
  }

  async send(method, path, body, headers) {
    const response = await fetch(new URL(path, this.base), {
      method,
      headers:
        body === undefined
          ? headers
          : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path} -> ${response.status}: ${raw}`);
    }
    return raw ? JSON.parse(raw) : undefined;
  }

  request(method, path, body) {
    return this.send(method, path, body, {
      "X-Foundry-Device-Credential": this.credential,
    });
  }

  ownerRequest(method, path, body) {
    return this.send(method, path, body, {
      Cookie: this.cookie,
      Origin: this.base,
    });
  }

  async login() {
    const response = await fetch(`${this.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: this.base },
      body: JSON.stringify({
        username: this.ownerUsername,
        password: this.password,
      }),
    });
    check(response.ok, `owner login failed: ${response.status}`);
    this.cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  }

  async boot() {
    await this.init();
    await this.startServer();
    execFileSync(
      this.serverBinary,
      [
        "users",
        "create",
        "--username",
        this.ownerUsername,
        "--role",
        "admin",
        "--password-stdin",
      ],
      {
        env: this.serverEnv(),
        input: `${this.password}\n`,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 60_000,
      },
    );
    await this.login();
    const token = execFileSync(
      this.serverBinary,
      ["devices", "pairing-token", "--username", this.ownerUsername],
      {
        env: this.serverEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      },
    ).trim();
    execFileSync(
      process.execPath,
      [
        this.workerCLI,
        "pair",
        "--server",
        this.base,
        "--workspace",
        this.workspace,
        "--token",
        token,
      ],
      {
        env: this.workerEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120_000,
      },
    );
    this.credential = JSON.parse(
      readFileSync(join(this.state, "daemon-config.json"), "utf8"),
    ).deviceCredential;
    check(this.credential, "pairing wrote no device credential");
    execFileSync(process.execPath, [this.workerCLI, "init", this.workspace], {
      env: this.workerEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    this.startWorker();
    const [device] = await until(
      () => this.ownerRequest("GET", "/api/devices").catch(() => []),
      (list) => list.length > 0,
      60_000,
      "the paired device is not listed",
    );
    this.deviceId = device.id;
    await this.ownerRequest("PUT", `/api/devices/${this.deviceId}/profiles`, {
      profileIds: [this.profile],
    });
  }

  startWorker() {
    check(!this.workerRunning(), "the Worker is already running");
    this.worker = this.spawnLogged(
      "worker",
      process.execPath,
      [
        this.workerCLI,
        "connect",
        "--server",
        this.base,
        "--workspace",
        this.workspace,
      ],
      this.workerEnv(),
    );
  }

  async killWorker() {
    check(this.workerRunning(), "the Worker is not running");
    const lockPid = readLockPid(this.state);
    check(
      lockPid === this.worker.pid,
      `refusing to kill: daemon.lock names ${lockPid}, not this stack's Worker (${this.worker.pid})`,
    );
    const worker = this.worker;
    const exited = once(worker, "exit");
    killTree(worker.pid);
    await exited;
  }

  async waitWorkerOnline() {
    const pid = this.worker.pid;
    await until(
      () => readLockPid(this.state),
      (lock) => lock === pid,
      60_000,
      "the Worker did not take the daemon lock",
    );
    const [workspace] = await until(
      () => this.request("GET", "/api/workspaces").catch(() => []),
      (list) => list.length > 0,
      60_000,
      "no workspace registered",
    );
    await until(
      () => this.ownerRequest("GET", "/api/agent-profiles").catch(() => []),
      (list) =>
        list.some(
          (item) =>
            item.id === this.profile &&
            item.deviceId === this.deviceId &&
            item.status === "healthy",
        ),
      180_000,
      `profile ${this.profile} never became healthy on this device`,
    );
    return workspace;
  }

  sessionClient(workspaceId) {
    const stack = this;
    return {
      start: (prompt, extra = {}) =>
        stack.request("POST", "/api/agent-sessions", {
          workspaceId,
          provider: "claude",
          profileId: stack.profile,
          prompt,
          source: "chat",
          ...extra,
        }),
      send: (id, prompt, extra = {}) =>
        stack.request("POST", `/api/agent-sessions/${id}/messages`, {
          prompt,
          ...extra,
        }),
      cancel: (id) =>
        stack.request("POST", `/api/agent-sessions/${id}/cancel`, {}),
      get: (id) => stack.request("GET", `/api/agent-sessions/${id}`),
      async settle(id, timeoutMs = 120_000) {
        return until(
          () => stack.request("GET", `/api/agent-sessions/${id}`),
          (session) => !ACTIVE_SESSION_STATUSES.has(session.status),
          timeoutMs,
          `${id} did not settle`,
          1000,
        );
      },
      async running(id, timeoutMs = 60_000) {
        return until(
          async () => {
            const session = await stack.request(
              "GET",
              `/api/agent-sessions/${id}`,
            );
            if (session.status !== "running") {
              check(
                ACTIVE_SESSION_STATUSES.has(session.status),
                `${id} settled before it ran: ${session.status}`,
              );
            }
            return session;
          },
          (session) => session.status === "running",
          timeoutMs,
          `${id} never started running`,
          500,
        );
      },
    };
  }

  printLogTails() {
    for (const name of ["server", "worker"]) {
      const path = join(this.logs, `${name}.log`);
      if (!existsSync(path)) continue;
      const tail = readFileSync(path, "utf8").trimEnd().split("\n").slice(-40);
      console.error(
        `--- ${name}.log (last ${tail.length} lines) ---\n${tail.join("\n")}`,
      );
    }
  }

  async teardown(keep = false) {
    if (this.workerRunning()) {
      const exited = once(this.worker, "exit");
      killTree(this.worker.pid);
      await exited;
    }
    try {
      console.log(await stopExecutionHosts(this.state, this.home));
    } catch (error) {
      this.leaked = error.message;
      console.error(`✖ execution host: ${error.message}`);
    }
    if (this.serverRunning()) await this.stopServer();
    if (keep) {
      console.log(`kept ${this.root}`);
    } else {
      // macOS can report ENOTEMPTY at the root when rm cannot enter a
      // sealed skill generation. Unseal the disposable state before removal.
      setDirectoryWriteAccess(this.state, true);
      removeSkillSnapshotTree(this.root);
    }
  }
}
