#!/usr/bin/env node
// Times operate_resource get_file through the server, one request at a time (or N in
// parallel), against a leased compute: what a runner fetch pays per piece.
//
//   FOUNDRY_SERVER_URL=… FOUNDRY_LEASE_TOKEN=… node scripts/measure-compute-transfer.mjs <leaseId> [sizes] [parallel]
//
// sizes: comma-separated bytes, default 4096,65536,262144,1048576. The first run creates
// a 16 MiB random file in the lease's scratch folder (foundry-remote/jobs/zz-measure) and
// leaves it there; remove it with `cleanup`, or scripts/remote-clean.sh. Do not run it
// against the dev Server host's own tunnel while others fetch: it moves real bytes.
const [lease, sizeList = "4096,65536,262144,1048576", parallel = "1"] =
  process.argv.slice(2);
const server = process.env.FOUNDRY_SERVER_URL;
const token = process.env.FOUNDRY_LEASE_TOKEN;
if (!lease || !server || !token) {
  console.error(
    "usage: FOUNDRY_SERVER_URL=… FOUNDRY_LEASE_TOKEN=… measure-compute-transfer.mjs <leaseId> [sizes] [parallel]",
  );
  process.exit(2);
}
let id = 0;
async function operate(op, args) {
  const started = performance.now();
  const response = await fetch(new URL("/api/mcp", server), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++id,
      method: "tools/call",
      params: {
        name: "operate_resource",
        arguments: {
          leaseId: lease,
          op,
          args: { scratch: "foundry-remote", ...args },
        },
      },
    }),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await response.text();
  return { seconds: (performance.now() - started) / 1000, bytes: text.length };
}
await operate("run", {
  command:
    "mkdir -p jobs/zz-measure && [ -s jobs/zz-measure/blob ] || head -c 16777216 /dev/urandom > jobs/zz-measure/blob",
  timeoutSec: 60,
});
const noop = await operate("run", { command: "true", timeoutSec: 30 });
console.log(`no-op round trip ${noop.seconds.toFixed(2)}s`);
for (const size of sizeList.split(",").map(Number)) {
  const started = performance.now();
  const results = await Promise.all(
    Array.from({ length: Number(parallel) }, (_, k) =>
      operate("get_file", {
        path: "jobs/zz-measure/blob",
        offset: k * 2_000_000,
        length: size,
      }),
    ),
  );
  const wall = (performance.now() - started) / 1000;
  const total = Number(parallel) * size;
  console.log(
    `get_file ${size} B x${parallel}: ${results.map((r) => r.seconds.toFixed(2)).join(" ")} s each, ${(total / wall / 1024).toFixed(0)} KiB/s aggregate`,
  );
}
