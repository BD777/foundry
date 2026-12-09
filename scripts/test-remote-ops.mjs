#!/usr/bin/env node
// remote-ops.mjs (the long-lived helper of scripts/lib/remote-compute.sh) against a fake
// compute behind /api/mcp, and the shell functions that use it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const scripts = import.meta.dirname;
// The helper's pipes need bash 4.1 (macOS's own bash is 3.2; the scripts run without it there).
const bashVersion = spawnSync(
  "bash",
  ["-c", 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'],
  {
    encoding: "utf8",
  },
).stdout.trim();
const [bashMajor, bashMinor] = bashVersion.split(".").map(Number);
const helperShell = bashMajor > 4 || (bashMajor === 4 && bashMinor >= 1);
const helper = path.join(scripts, "lib", "remote-ops.mjs");

/** A compute behind /api/mcp: what it was asked, and how it answers (override per test). */
async function fakeCompute(behave = () => undefined) {
  const state = {
    requests: [],
    uploads: new Map(),
    inFlight: 0,
    peak: 0,
    blob: randomBytes(20_000),
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      state.inFlight++;
      state.peak = Math.max(state.peak, state.inFlight);
      const { op, args, leaseId } = JSON.parse(body).params.arguments;
      state.requests.push({
        op,
        args,
        leaseId,
        auth: req.headers.authorization,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      let result = behave(op, args, state);
      if (!result) {
        if (op === "run")
          result = {
            ok: true,
            text: JSON.stringify({
              exitCode: args.command.includes("fail") ? 3 : 0,
              stdout: `ran: ${args.command}\n`,
              stderr: args.command.includes("fail") ? "boom\n" : "",
            }),
          };
        else if (op === "put_files") {
          const have = state.uploads.get(args.upload) ?? Buffer.alloc(0);
          if (args.offset !== have.length)
            result = {
              ok: false,
              errorCode: "upload_offset",
              error: `this upload has ${have.length} bytes`,
              text: JSON.stringify({
                upload: args.upload,
                received: have.length,
              }),
            };
          else {
            state.uploads.set(
              args.upload,
              Buffer.concat([have, Buffer.from(args.data, "base64")]),
            );
            result = {
              ok: true,
              text: JSON.stringify({
                upload: args.upload,
                received: have.length,
              }),
            };
          }
        } else if (op === "get_file") {
          const data = state.blob.subarray(
            args.offset,
            args.offset + args.length,
          );
          result = {
            ok: true,
            text: JSON.stringify({
              size: state.blob.length,
              offset: args.offset,
              truncated: args.offset + data.length < state.blob.length,
              data: data.toString("base64"),
            }),
          };
        } else result = { ok: true, text: JSON.stringify({ op }) };
      }
      state.inFlight--;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text:
                  result.raw ??
                  JSON.stringify({ results: [{ op, ...result }] }),
              },
            ],
          },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
  };
}

/** The helper as a child process: ask(line) → its one-line answer. */
function startHelper(t, server) {
  const child = spawn(process.execPath, [helper, "lease_test"], {
    env: {
      ...process.env,
      FOUNDRY_SERVER_URL: server.url,
      FOUNDRY_LEASE_TOKEN: "tok",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  t.after(() => child.kill());
  return async (line) => {
    child.stdin.write(`${line}\n`);
    return (await lines.next()).value;
  };
}

function temp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "remote-ops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a command runs on the lease and its output and exit code come back through files", async (t) => {
  const compute = await fakeCompute();
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  writeFileSync(path.join(dir, "ok.sh"), "echo hello\nuname");
  assert.equal(await ask("ping"), "OK");
  const ok = [
    "run",
    30,
    "scratch",
    path.join(dir, "ok.sh"),
    path.join(dir, "o"),
    path.join(dir, "e"),
  ];
  assert.equal(await ask(ok.join(" ")), "OK 0");
  assert.equal(
    readFileSync(path.join(dir, "o"), "utf8"),
    "ran: echo hello\nuname\n",
  );
  writeFileSync(path.join(dir, "bad.sh"), "fail now");
  assert.equal(
    await ask(
      [
        "run",
        30,
        "scratch",
        path.join(dir, "bad.sh"),
        path.join(dir, "o"),
        path.join(dir, "e"),
      ].join(" "),
    ),
    "OK 3",
  );
  assert.equal(readFileSync(path.join(dir, "e"), "utf8"), "boom\n");
  const first = compute.state.requests[0];
  assert.equal(first.leaseId, "lease_test");
  assert.equal(first.auth, "Bearer tok");
  assert.deepEqual(first.args, {
    scratch: "scratch",
    command: "echo hello\nuname",
    timeoutSec: 30,
  });
});

test("a refused or broken operation answers one ERR line", async (t) => {
  const compute = await fakeCompute((op) =>
    op === "cleanup"
      ? { ok: false, errorCode: "stale_lease", error: "the lease ended" }
      : op === "git_sync"
        ? { raw: "device_error: device did not answer a ping" }
        : undefined,
  );
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  writeFileSync(
    path.join(dir, "a.json"),
    JSON.stringify({ scratch: "s", path: "x" }),
  );
  assert.equal(
    await ask(
      `op cleanup ${path.join(dir, "a.json")} ${path.join(dir, "out")}`,
    ),
    "ERR cleanup failed: stale_lease: the lease ended",
  );
  assert.match(
    await ask(
      `op git_sync ${path.join(dir, "a.json")} ${path.join(dir, "out")}`,
    ),
    /^ERR git_sync: device_error: device did not answer a ping$/,
  );
  assert.match(await ask("frobnicate"), /^ERR unknown request frobnicate$/);
  assert.equal(
    await ask(`op other ${path.join(dir, "a.json")} ${path.join(dir, "out")}`),
    "OK",
  );
  assert.equal(readFileSync(path.join(dir, "out"), "utf8"), '{"op":"other"}');
});

test("an upload is one request: pieces in order, one at a time, each within the piece size", async (t) => {
  const compute = await fakeCompute();
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  const file = path.join(dir, "archive.tgz");
  const content = randomBytes(2_500_000);
  writeFileSync(file, content);
  assert.equal(
    await ask(`upload ${file} file cache/a.tgz up1 scratch 1000000`),
    "OK",
  );
  assert.ok(compute.state.uploads.get("up1").equals(content));
  const pieces = compute.state.requests.filter((r) => r.op === "put_files");
  assert.deepEqual(
    pieces.map((p) => p.args.offset),
    [0, 1_000_000, 2_000_000],
  );
  assert.deepEqual(
    pieces.map((p) => p.args.done),
    [false, false, true],
  );
  assert.equal(pieces[0].args.dest, "cache/a.tgz");
  assert.equal(
    compute.state.peak,
    1,
    "never two pieces of one upload in flight",
  );

  // The default piece fits the server's put_files limit (768 KiB of base64).
  writeFileSync(file, randomBytes(1_800_000));
  await ask(`upload ${file} file cache/b.tgz up2 scratch`);
  const sized = compute.state.requests.filter(
    (r) => r.op === "put_files" && r.args.upload === "up2",
  );
  assert.ok(
    sized.every((p) => p.args.data.length <= 768 * 1024),
    sized.map((p) => p.args.data.length).join(),
  );
  assert.equal(sized.length, 4);

  writeFileSync(file, "");
  assert.equal(await ask(`upload ${file} file cache/empty up3 scratch`), "OK");
  assert.equal(compute.state.uploads.get("up3").length, 0);
});

test("a piece that landed while its answer was lost: the next try goes on from what the device has", async (t) => {
  let lost = false;
  const compute = await fakeCompute((op, args, state) => {
    if (op === "put_files" && args.offset === 1000 && !lost) {
      lost = true;
      // The piece is stored, but the answer never comes back.
      state.uploads.set(
        args.upload,
        Buffer.concat([
          state.uploads.get(args.upload),
          Buffer.from(args.data, "base64"),
        ]),
      );
      return { raw: "device_error: device did not answer a ping" };
    }
    return undefined;
  });
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  const file = path.join(dir, "f");
  const content = randomBytes(3000);
  writeFileSync(file, content);
  // The first lost answer fails the call (the caller starts the upload again)...
  assert.match(
    await ask(`upload ${file} file d up scratch 1000`),
    /^ERR put_files: device_error/,
  );
  // ...and the second attempt starts at offset 0 again and ends whole.
  assert.equal(await ask(`upload ${file} file d up scratch 1000`), "OK");
  assert.ok(compute.state.uploads.get("up").equals(content));
});

test("a device that is ahead of the upload says so and the helper carries on from there", async (t) => {
  const compute = await fakeCompute();
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  const file = path.join(dir, "f");
  const content = randomBytes(3000);
  writeFileSync(file, content);
  // The device already has the first 1000 bytes of this upload.
  compute.state.uploads.set("up", content.subarray(0, 1000));
  // Offset 0 would restart a real upload; here the fake rejects it with where it is.
  const original = compute.state.uploads.get("up");
  assert.equal(original.length, 1000);
  const answer = await ask(`upload ${file} file d up scratch 1000`);
  assert.equal(answer, "OK");
  assert.ok(compute.state.uploads.get("up").equals(content));
});

test("a file is read in pieces appended to a local file, and a server that cuts results gets small ones", async (t) => {
  let cut = true;
  const compute = await fakeCompute((op, args) =>
    op === "get_file" && args.length > 6000 && cut
      ? { raw: "…[cut; narrow it]" }
      : undefined,
  );
  t.after(compute.close);
  const ask = startHelper(t, compute);
  const dir = temp(t);
  const local = path.join(dir, "got");
  let offset = 0;
  let truncated = true;
  while (truncated) {
    const [ok, bytes, more] = (
      await ask(`get scratch jobs/x/log ${offset} ${local}`)
    ).split(" ");
    assert.equal(ok, "OK");
    offset += Number(bytes);
    truncated = more === "true";
  }
  assert.ok(readFileSync(local).equals(compute.state.blob));
  const sizes = compute.state.requests
    .filter((r) => r.op === "get_file")
    .map((r) => r.args.length);
  assert.equal(sizes[0], 4 * 1024 * 1024, "asks for a large piece first");
  assert.ok(
    sizes.slice(1).every((size) => size === 6000),
    "then only what fits",
  );
});

/** bash -c script, without blocking this process (the fake compute lives in it). */
function bash(script, env) {
  const child = spawn("bash", ["-c", script], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) =>
    child.on("close", (status) => resolve({ status, stdout, stderr })),
  );
}

/** The shell side: run_shell, operate and upload through the helper, with no CLI at all. */
test(
  "the shell functions use the helper and start no foundry CLI",
  { skip: !helperShell && `bash ${bashVersion} has no helper` },
  async (t) => {
    const compute = await fakeCompute();
    t.after(compute.close);
    const dir = temp(t);
    const file = path.join(dir, "up");
    writeFileSync(file, randomBytes(700_000));
    const script = `
set -euo pipefail
root=${JSON.stringify(path.dirname(scripts))}
scratch=sc
FOUNDRY_CLI=/bin/false
source "$root/scripts/lib/remote-compute.sh"
rc_lease=lease_test
rc_ops_start
rc_ops_alive || { echo "helper not running" >&2; exit 1; }
out="$(run_shell 30 'echo a; echo b')"
printf 'stdout=%s\\n' "$out"
if run_shell 30 'fail please' 2>"$rc_work/err"; then echo "should fail" >&2; exit 1; fi
printf 'stderr=%s\\n' "$(cat "$rc_work/err")"
upload ${file} file cache/x
echo '{"scratch":"sc","path":"p"}' > "$rc_work/a.json"
printf 'operate=%s\\n' "$(operate "$rc_work/a.json" cleanup)"
`;
    const result = await bash(script, {
      ...process.env,
      FOUNDRY_SERVER_URL: compute.url,
      FOUNDRY_LEASE_TOKEN: "tok",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /stdout=ran: echo a; echo b/);
    assert.match(result.stdout, /stderr=boom/);
    assert.match(result.stdout, /operate=\{"op":"cleanup"\}/);
    const puts = compute.state.requests.filter((r) => r.op === "put_files");
    assert.equal(puts.length, 2, "700 kB goes in two pieces");
    assert.equal(compute.state.peak, 1);
  },
);

test("without a server URL the shell falls back to the CLI path", () => {
  const script = `
set -euo pipefail
root=${JSON.stringify(path.dirname(scripts))}
FOUNDRY_CLI=/bin/false
source "$root/scripts/lib/remote-compute.sh"
rc_lease=lease_test
rc_ops_start
rc_ops_alive && { echo "helper started"; exit 1; }
echo no-helper
`;
  const env = { ...process.env };
  delete env.FOUNDRY_SERVER_URL;
  const result = spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no-helper/);
});

test(
  "a helper that died mid-run does not end the script: the call goes through the CLI",
  { skip: !helperShell && `bash ${bashVersion} has no helper` },
  async (t) => {
    const compute = await fakeCompute();
    t.after(compute.close);
    const dir = temp(t);
    const cli = path.join(dir, "foundry");
    const answer = JSON.stringify({
      results: [
        {
          op: "run",
          ok: true,
          text: JSON.stringify({
            exitCode: 0,
            stdout: "via-cli\n",
            stderr: "",
          }),
        },
      ],
    });
    writeFileSync(cli, `#!/bin/sh\ncat <<'JSON'\n${answer}\nJSON\n`, {
      mode: 0o755,
    });
    const script = `
set -euo pipefail
root=${JSON.stringify(path.dirname(scripts))}
scratch=sc
source "$root/scripts/lib/remote-compute.sh"
rc_lease=lease_test
rc_ops_start
printf 'before=%s\\n' "$(run_shell 30 'echo x')"
kill "$rc_ops_pid"; wait "$rc_ops_pid" 2>/dev/null || true
printf 'after=%s\\n' "$(run_shell 30 'echo x')"
`;
    const result = await bash(script, {
      ...process.env,
      FOUNDRY_CLI: cli,
      FOUNDRY_SERVER_URL: compute.url,
      FOUNDRY_LEASE_TOKEN: "tok",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /before=ran: echo x/);
    assert.match(result.stdout, /after=via-cli/);
  },
);
