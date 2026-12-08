#!/usr/bin/env node
// remote-fetch against a simulated server that is slow, aborts, or fails: slow pieces
// shrink and are retried, finished pieces are kept for the next run, and the result is
// verified against its sha256.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.join(import.meta.dirname, "lib", "remote-fetch.mjs");
const MiB = 1024 * 1024;
const file = randomBytes(9 * MiB + 12345);
const sha = createHash("sha256").update(file).digest("hex");

/** A server answering get_file for `file`; behave(request) decides how. */
async function fakeServer(behave) {
  const requests = [];
  let inFlight = 0;
  let peak = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { offset, length } = JSON.parse(body).params.arguments.args;
      const request = { offset, length, seq: requests.length };
      requests.push(request);
      inFlight++;
      peak = Math.max(peak, inFlight);
      res.on("close", () => inFlight--);
      const action = behave(request);
      if (action === "hang") return;
      if (action === "reset") return req.socket.destroy();
      res.setHeader("Content-Type", "application/json");
      let data = file.subarray(offset, offset + length);
      if (action === "corrupt") data = Buffer.from(data).fill(0x42);
      const text = JSON.stringify({
        path: "jobs/file",
        size: file.length,
        offset,
        length: data.length,
        truncated: false,
        data: data.toString("base64"),
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ results: [{ ok: true, text }] }),
              },
            ],
          },
        }),
      );
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    peak: () => peak,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

async function fetchWith(t, server, { cache, expectSha = sha, env = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-fetch-adapt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, "file");
  const cacheDir = cache ?? path.join(dir, "cache");
  const args = [script, "lease_test", "scratch", "jobs/file", out];
  if (expectSha) args.push(expectSha);
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      FOUNDRY_SERVER_URL: server.url,
      FOUNDRY_LEASE_TOKEN: "test",
      REMOTE_FETCH_PIECE_TIMEOUT_MS: "1000",
      REMOTE_FETCH_SHRINK_MS: "50",
      REMOTE_FETCH_CACHE: cacheDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const status = await new Promise((done) => child.on("exit", done));
  return { status, stderr, out, cacheDir };
}

test("a server too slow for 4 MB answers gets 1 MiB pieces, and few in flight", async (t) => {
  const server = await fakeServer((r) => (r.length > MiB ? "hang" : "ok"));
  t.after(() => server.close());
  const result = await fetchWith(t, server);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(result.out)).equals(file), true);
  assert.match(result.stderr, /1 timed out/);
  const sizes = server.requests.map((r) => r.length);
  assert.equal(sizes[0], 4 * MiB);
  assert.ok(
    sizes.slice(1).every((size) => size <= MiB),
    sizes.join(),
  );
  assert.ok(server.peak() <= 2, `peak ${server.peak()}`);
});

test("the piece size that worked after a slow probe is remembered, so the next run skips the 4 MB probe", async (t) => {
  const cache = await mkdtemp(path.join(tmpdir(), "remote-fetch-hint-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const slow = await fakeServer((r) => (r.length > MiB ? "hang" : "ok"));
  t.after(() => slow.close());
  const first = await fetchWith(t, slow, { cache });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(slow.requests[0].length, 4 * MiB);

  const again = await fakeServer((r) => (r.length > MiB ? "hang" : "ok"));
  t.after(() => again.close());
  const second = await fetchWith(t, again, { cache });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(again.requests[0].length, MiB, "starts at the remembered size");
  assert.doesNotMatch(second.stderr, /timed out/);
  const hint = JSON.parse(
    readFileSync(path.join(cache, "piece-size.json"), "utf8"),
  );
  assert.equal(hint.step, MiB);
});

test("when pieces start timing out, the size and the pace both drop", async (t) => {
  // The first piece is answered; from then on nothing over 1 MiB arrives in time.
  const server = await fakeServer((r) =>
    r.seq > 0 && r.length > MiB ? "hang" : "ok",
  );
  t.after(() => server.close());
  const result = await fetchWith(t, server, {
    env: { REMOTE_FETCH_PARALLEL: "6" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(result.out)).equals(file), true);
  assert.match(result.stderr, /timed out/);
  assert.match(
    result.stderr,
    /the server is slow; 1 piece\(s\) in flight, 1024 KiB/,
  );
  // The sizes walk down (4 MiB, 2 MiB, 1 MiB) until pieces fit; then they stay there.
  const tail = server.requests.slice(-4).map((r) => r.length);
  assert.ok(
    tail.every((length) => length <= MiB),
    tail.join(),
  );
});

test("a piece that times out once is asked for again in halves, not abandoned", async (t) => {
  // Only the piece at 4 MiB hangs, and only while it is asked for whole.
  const server = await fakeServer((r) =>
    r.offset === 4 * MiB && r.length === 4 * MiB ? "hang" : "ok",
  );
  t.after(() => server.close());
  const result = await fetchWith(t, server);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(result.out)).equals(file), true);
  const second = server.requests.filter(
    (r) => r.offset >= 4 * MiB && r.offset < 8 * MiB,
  );
  assert.ok(
    second.some((r) => r.length === 4 * MiB),
    "asked whole first",
  );
  assert.ok(
    second.some((r) => r.length === 2 * MiB),
    "then in halves",
  );
});

test("aborted connections are retried", async (t) => {
  let resets = 0;
  const server = await fakeServer((r) =>
    r.offset > 0 && resets++ < 2 ? "reset" : "ok",
  );
  t.after(() => server.close());
  const result = await fetchWith(t, server);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(result.out)).equals(file), true);
});

test("a failed fetch keeps its finished pieces and the next run asks only for the rest", async (t) => {
  const cache = await mkdtemp(path.join(tmpdir(), "remote-fetch-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  // After the first piece and one more, every request hangs: the run gives up.
  const broken = await fakeServer((r) => (r.seq >= 2 ? "hang" : "ok"));
  const failed = await fetchWith(t, broken, {
    cache,
    env: { REMOTE_FETCH_RETRIES: "2", REMOTE_FETCH_PARALLEL: "1" },
  });
  broken.close();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /kept for the next run/);
  assert.equal(existsSync(path.join(cache, sha, "ranges.json")), true);
  const keptOffsets = keptBytes(path.join(cache, sha, "ranges.json"));
  assert.ok(keptOffsets > 0, "something was kept");

  const healthy = await fakeServer(() => "ok");
  t.after(() => healthy.close());
  const resumed = await fetchWith(t, healthy, { cache });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stderr, /resuming/);
  assert.equal((await readFile(resumed.out)).equals(file), true);
  const fetched = healthy.requests
    .slice(1)
    .reduce((sum, r) => sum + r.length, 0);
  assert.ok(
    fetched <= file.length - keptOffsets,
    `fetched ${fetched} again of ${file.length - keptOffsets} missing`,
  );
  assert.equal(
    readdirSync(cache).length,
    0,
    "the cache entry is removed once the file is whole",
  );
});

/** Bytes the cache entry says are on disk. */
function keptBytes(rangesFile) {
  const { ranges } = JSON.parse(readFileSync(rangesFile, "utf8"));
  return ranges.reduce((sum, [start, end]) => sum + end - start, 0);
}

test("a damaged piece fails the checksum, discards the saved pieces and exits non-zero", async (t) => {
  const server = await fakeServer((r) =>
    r.offset === 4 * MiB ? "corrupt" : "ok",
  );
  t.after(() => server.close());
  const result = await fetchWith(t, server);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /arrived damaged/);
  assert.equal(existsSync(path.join(result.cacheDir, sha)), false);
  assert.equal(existsSync(result.out), false);
});

test("without a sha256 the file is written in place and nothing is cached", async (t) => {
  const server = await fakeServer(() => "ok");
  t.after(() => server.close());
  const result = await fetchWith(t, server, { expectSha: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(result.out)).equals(file), true);
  assert.equal(existsSync(result.cacheDir), false);
});
