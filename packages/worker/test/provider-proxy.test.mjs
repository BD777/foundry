import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  createServer as createNetServer,
  connect as netConnect,
} from "node:net";
import { statSync } from "node:fs";
import test from "node:test";
import {
  clearProviderProxy,
  describeProviderProxy,
  ensureSocksHttpBridge,
  getProviderProxy,
  mergeSafeNoProxy,
  providerFetch,
  providerProxiesPath,
  reportedProviderProxies,
  resolveProviderProxyEnv,
  setProviderProxy,
} from "../dist/platform/provider-proxy.js";
import { applyProviderProxySetting } from "../dist/daemon/handlers/device.js";
import { readWorkerProxy } from "../dist/platform/server-link/server-proxy.js";
import { redactSecrets } from "../dist/platform/secret-redaction.js";

test("provider proxies are stored per provider, redacted, and separate from worker proxy", async () => {
  const saved = setProviderProxy(
    "antigravity_local",
    "http://alice:super-secret-proxy-pw@10.251.248.226:17890",
    ".byted.org, .bytedance.net",
  );
  assert.deepEqual(saved, {
    proxy: "http://10.251.248.226:17890",
    noProxy: ".byted.org, .bytedance.net",
  });
  // Worker proxy remains completely untouched.
  assert.equal(readWorkerProxy(), undefined);
  if (process.platform !== "win32") {
    assert.equal(statSync(providerProxiesPath()).mode & 0o777, 0o600);
  }

  assert.deepEqual(describeProviderProxy("antigravity_local"), {
    proxy: "http://10.251.248.226:17890",
    noProxy: ".byted.org, .bytedance.net",
  });
  assert.deepEqual(reportedProviderProxies(), {
    antigravity_local: {
      proxy: "http://10.251.248.226:17890",
      noProxy: ".byted.org, .bytedance.net",
    },
  });

  const env = await resolveProviderProxyEnv("antigravity_local");
  assert.equal(
    env.HTTPS_PROXY,
    "http://alice:super-secret-proxy-pw@10.251.248.226:17890/",
  );
  assert.equal(env.HTTP_PROXY, env.HTTPS_PROXY);
  assert.equal(env.ALL_PROXY, env.HTTPS_PROXY);
  assert.equal(
    env.NO_PROXY,
    "localhost,127.0.0.1,::1,.byted.org,.bytedance.net",
  );
  assert.equal(env.no_proxy, env.NO_PROXY);
  // Registered as known secret so errors never leak the password.
  assert.ok(
    !redactSecrets("failed via super-secret-proxy-pw").includes(
      "super-secret-proxy-pw",
    ),
  );

  // Unconfigured provider gets no proxy overrides.
  assert.deepEqual(await resolveProviderProxyEnv("claude_local"), {});

  // Daemon handler helper sets and clears cleanly.
  const viaHandler = applyProviderProxySetting({
    providerId: "claude_local",
    url: "socks5h://127.0.0.1:1080",
    noProxy: ".internal",
  });
  assert.deepEqual(viaHandler, {
    providerId: "claude_local",
    proxy: "socks5h://127.0.0.1:1080",
    noProxy: ".internal",
  });
  assert.deepEqual(
    applyProviderProxySetting({ providerId: "claude_local", clear: true }),
    { providerId: "claude_local" },
  );
  assert.equal(getProviderProxy("claude_local"), undefined);

  clearProviderProxy("antigravity_local");
  assert.equal(getProviderProxy("antigravity_local"), undefined);
});

test("mergeSafeNoProxy always retains loopback hosts", () => {
  assert.equal(mergeSafeNoProxy(), "localhost,127.0.0.1,::1");
  assert.equal(
    mergeSafeNoProxy("127.0.0.1, .corp.example , LOCALHOST"),
    "localhost,127.0.0.1,::1,.corp.example",
  );
});

test("socks5h provider proxy transparently bridges HTTP CONNECT and plain HTTP", async () => {
  // Minimal echo HTTP target.
  const target = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`ok:${req.url}`);
  });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = target.address().port;

  // Minimal SOCKS5 server supporting no-auth CONNECT (IPv4 & domain).
  const socksServer = createNetServer((client) => {
    let stage = 0;
    client.on("data", (chunk) => {
      if (stage === 0) {
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
        return;
      }
      if (stage === 1) {
        stage = 2;
        const atyp = chunk[3];
        let host;
        let portOffset;
        if (atyp === 1) {
          host = `${chunk[4]}.${chunk[5]}.${chunk[6]}.${chunk[7]}`;
          portOffset = 8;
        } else if (atyp === 3) {
          const len = chunk[4];
          host = chunk.subarray(5, 5 + len).toString("utf8");
          portOffset = 5 + len;
        } else {
          client.end();
          return;
        }
        const port = chunk.readUInt16BE(portOffset);
        const upstream = netConnect(port, host, () => {
          client.write(
            Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
          );
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on("error", () => client.destroy());
      }
    });
  });
  await new Promise((resolve) => socksServer.listen(0, "127.0.0.1", resolve));
  const socksPort = socksServer.address().port;

  try {
    const socksUrl = `socks5h://127.0.0.1:${socksPort}`;
    setProviderProxy("socks_test", socksUrl);
    const env = await resolveProviderProxyEnv("socks_test");
    assert.ok(env.HTTPS_PROXY.startsWith("http://127.0.0.1:"));
    assert.equal(env.HTTP_PROXY, env.HTTPS_PROXY);
    assert.equal(env.ALL_PROXY, socksUrl);

    const bridgeUrl = await ensureSocksHttpBridge(socksUrl);
    assert.equal(bridgeUrl, env.HTTPS_PROXY);

    // Verify CONNECT tunnel through the bridge to our local HTTP target.
    const bridgePort = Number(new URL(bridgeUrl).port);
    const body = await new Promise((resolve, reject) => {
      const sock = netConnect(bridgePort, "127.0.0.1", () => {
        sock.write(
          `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
        );
      });
      let established = false;
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        if (!established && buf.includes("\r\n\r\n")) {
          established = true;
          assert.ok(buf.startsWith("HTTP/1.1 200"));
          buf = "";
          sock.write(
            `GET /via-socks HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`,
          );
        }
      });
      sock.on("end", () => resolve(buf));
      sock.on("error", reject);
    });
    assert.ok(String(body).includes("ok:/via-socks"));

    // Verify providerFetch respects NO_PROXY for 127.0.0.1 directly.
    const directRes = await providerFetch(
      "socks_test",
      `http://127.0.0.1:${targetPort}/direct`,
    );
    assert.equal(await directRes.text(), "ok:/direct");
  } finally {
    clearProviderProxy("socks_test");
    socksServer.close();
    target.close();
  }
});
