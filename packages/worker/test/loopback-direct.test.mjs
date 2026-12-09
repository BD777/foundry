// DEV-403: an agent whose environment names an egress proxy must still reach
// Foundry's loopback MCP forwarder directly. On byte-dev the session's
// NO_PROXY listed only the Server host, so Claude Code's MCP calls to
// http://127.0.0.1:<port>/api/mcp went through the shared egress proxy, which
// reset them as soon as a few were in flight; each reset left the MCP server
// disconnected for the rest of the turn.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer, Agent, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  mergeLoopbackNoProxy,
  withLoopbackDirect,
} from "../dist/platform/loopback-no-proxy.js";
import { spawnAgentProcess } from "../dist/platform/process/agent-processes.js";
import { workerProxyEnvironment } from "../dist/platform/server-link/server-proxy.js";
import {
  serverMcpURL,
  startServerMcpForwarder,
} from "../dist/platform/server-link/server-mcp-forwarder.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("loopback is excluded from any proxy an environment names, and only then", () => {
  assert.equal(mergeLoopbackNoProxy(), "localhost,127.0.0.1,::1");
  assert.equal(
    mergeLoopbackNoProxy("dev.foundryapp.app, 127.0.0.1", ".corp"),
    "localhost,127.0.0.1,::1,dev.foundryapp.app,.corp",
  );

  const proxied = withLoopbackDirect({
    HTTP_PROXY: "http://127.0.0.1:12263",
    NO_PROXY: "dev.foundryapp.app",
  });
  assert.equal(proxied.NO_PROXY, "localhost,127.0.0.1,::1,dev.foundryapp.app");
  assert.equal(proxied.no_proxy, proxied.NO_PROXY);
  assert.equal(proxied.HTTP_PROXY, "http://127.0.0.1:12263");

  const lower = withLoopbackDirect({
    https_proxy: "http://proxy.example:8118",
    no_proxy: ".byted.org",
  });
  assert.equal(lower.NO_PROXY, "localhost,127.0.0.1,::1,.byted.org");

  const wildcard = withLoopbackDirect({
    ALL_PROXY: "socks5://p:1",
    NO_PROXY: "*",
  });
  assert.equal(wildcard.NO_PROXY, "localhost,127.0.0.1,::1,*");

  const direct = { PATH: "/bin", NO_PROXY: "dev.foundryapp.app" };
  assert.equal(withLoopbackDirect(direct), direct, "no proxy: nothing changes");
  const input = { HTTP_PROXY: "http://p:1" };
  withLoopbackDirect(input);
  assert.equal(
    input.NO_PROXY,
    undefined,
    "the caller's environment is not changed",
  );
});

test("the Worker's proxy variables for a child keep loopback direct", () => {
  const env = workerProxyEnvironment(undefined, {
    HTTPS_PROXY: "http://proxy.example:8118",
    NO_PROXY: "dev.foundryapp.app",
  });
  assert.match(
    env.NO_PROXY,
    /^localhost,127\.0\.0\.1,::1,dev\.foundryapp\.app$/,
  );
});

/** A client that reads its proxy from the environment, as the agent CLIs do. */
const clientScript = `
const { EnvHttpProxyAgent, fetch } = await import(process.argv[1]);
const dispatcher = new EnvHttpProxyAgent();
const calls = Array.from({ length: Number(process.argv[3]) }, () =>
  fetch(process.argv[2], { method: "POST", body: "{}", dispatcher, signal: AbortSignal.timeout(2000) })
    .then((response) => response.status, (error) => error.cause?.code ?? error.name));
const tally = {};
for (const result of await Promise.all(calls)) tally[result] = (tally[result] ?? 0) + 1;
console.log(JSON.stringify(tally));
process.exit(0);
`;

function runClient(spawnFn, url, env, calls) {
  const undici = pathToFileURL(
    createRequire(import.meta.url).resolve("undici"),
  ).href;
  const child = spawnFn(
    process.execPath,
    ["--input-type=module", "-e", clientScript, undici, url, String(calls)],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const killer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  return new Promise((resolve) =>
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      let tally;
      try {
        tally = JSON.parse(out);
      } catch {
        tally = `unparsable output ${JSON.stringify(out)}`;
      }
      resolve({ tally, err: `${err} (exit ${code} ${signal ?? ""})` });
    }),
  );
}

test("an agent process under an egress proxy that resets loopback traffic still reaches the MCP forwarder", async (t) => {
  // The device's shared relay: whatever it is asked to carry to loopback, it resets.
  const proxied = [];
  const proxy = createServer((request) => {
    proxied.push(request.url);
    request.socket.destroy();
  });
  // Clients tunnel through it with CONNECT.
  proxy.on("connect", (request, socket) => {
    proxied.push(request.url);
    socket.destroy();
  });
  const proxyPort = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  // The Foundry server behind the Worker's forwarder.
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"jsonrpc":"2.0","id":1,"result":{}}');
    });
  });
  const serverPort = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const serverURL = `http://127.0.0.1:${serverPort}`;
  const stop = await startServerMcpForwarder(serverURL);
  t.after(stop);
  const forwarder = serverMcpURL(`${serverURL}/api/mcp`);
  assert.notEqual(
    forwarder,
    `${serverURL}/api/mcp`,
    "the session talks to the loopback forwarder",
  );

  const session = {
    ...process.env,
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: "dev.foundryapp.app",
  };
  // The control: started as a plain child, the environment sends loopback to the
  // proxy, which resets it: not one call comes back.
  const plain = await runClient(spawn, forwarder, session, 12);
  assert.ok(proxied.length >= 12, `${proxied.length} calls went to the proxy`);
  assert.equal(plain.tally[200], undefined, JSON.stringify(plain));

  proxied.length = 0;
  const agent = await runClient(spawnAgentProcess, forwarder, session, 12);
  assert.deepEqual(agent.tally, { 200: 12 }, agent.err);
  assert.equal(proxied.length, 0, "no call went through the proxy");
});

test("the forwarder answers the next call after the server behind it restarted", async (t) => {
  // A handoff: the old process exits and a new one takes the same port.
  const answer = (name) => (request, response) => {
    request.resume();
    request.on("end", () => response.end(name));
  };
  let server = createServer(answer("old"));
  const port = await listen(server);
  const serverURL = `http://127.0.0.1:${port}`;
  const stop = await startServerMcpForwarder(serverURL);
  t.after(stop);
  const forwarder = new URL(serverMcpURL(`${serverURL}/api/mcp`));
  // The client holds a keep-alive connection to the forwarder, as Claude Code does.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const call = () =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: forwarder.hostname,
          port: forwarder.port,
          path: forwarder.pathname,
          method: "POST",
          agent,
        },
        (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve(body));
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
  assert.equal(await call(), "old");
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  server = createServer(answer("new"));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  assert.equal(await call(), "new");
  assert.equal(await call(), "new");
});

test("Claude's launch environment keeps loopback direct under the account's proxy", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "foundry-loopback-launch-"));
  process.env.FOUNDRY_STATE_ROOT = root;
  try {
    const { claudeTurnOptions } =
      await import("../dist/session/runner/claude-launch.js");
    const { baseOptions } = claudeTurnOptions(
      {
        workspacePath: root,
        session: { id: "sess_loopback", workspaceId: "ws_1", turns: [] },
        sessionDir: root,
        profile: { id: "claude_local", runtime: "claude", label: "Claude" },
        plan: {
          env: {
            PATH: "/usr/bin",
            HTTP_PROXY: "http://127.0.0.1:12263",
            HTTPS_PROXY: "http://127.0.0.1:12263",
            NO_PROXY: "dev.foundryapp.app",
          },
          settings: { env: {} },
        },
      },
      "/bin/claude",
    );
    assert.equal(
      baseOptions.env.NO_PROXY,
      "localhost,127.0.0.1,::1,dev.foundryapp.app",
    );
    assert.equal(baseOptions.env.no_proxy, baseOptions.env.NO_PROXY);
    assert.equal(baseOptions.env.HTTP_PROXY, "http://127.0.0.1:12263");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
