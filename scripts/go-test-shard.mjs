#!/usr/bin/env node
// Deterministic Go package test sharder for parallel CI jobs.
// Uses `go test -list ^Test` as the authoritative list of top-level tests,
// partitions them round-robin across N shards (guaranteed disjoint union = 100%),
// and runs `go test -run ^(T1|T2|...)$ <pkg>`.
//
// Usage:
//   node scripts/go-test-shard.mjs --shard 1/2 --pkg ./internal/httpapi [--cwd apps/server] [--dry-run] [-- <extra go test flags>]
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseShard(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(String(spec ?? "").trim());
  if (!match) {
    throw new Error(
      `Invalid --shard "${spec}" (expected <index>/<total>, 1-based).`,
    );
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid --shard "${spec}" (index must be 1..total).`);
  }
  return { index, total };
}

export function parseListedTests(stdout) {
  const names = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Test[A-Za-z0-9_]+$/.test(line) && line !== "TestMain") {
      names.push(line);
    }
  }
  return [...new Set(names)].sort();
}

export function selectShard(tests, { index, total }) {
  return tests.filter((_, i) => i % total === index - 1);
}

export function buildRunRegex(tests) {
  if (tests.length === 0) return "^$";
  const escaped = tests.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return `^(${escaped.join("|")})$`;
}

function main() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const own = sep >= 0 ? argv.slice(0, sep) : argv;
  const extraGoArgs = sep >= 0 ? argv.slice(sep + 1) : [];

  let shardSpec = "";
  let pkg = "";
  let cwd = resolve(
    fileURLToPath(new URL("..", import.meta.url)),
    "apps/server",
  );
  let dryRun = false;

  for (let i = 0; i < own.length; i++) {
    const arg = own[i];
    if (arg === "--shard") shardSpec = own[++i] ?? "";
    else if (arg.startsWith("--shard="))
      shardSpec = arg.slice("--shard=".length);
    else if (arg === "--pkg") pkg = own[++i] ?? "";
    else if (arg.startsWith("--pkg=")) pkg = arg.slice("--pkg=".length);
    else if (arg === "--cwd") cwd = resolve(own[++i] ?? ".");
    else if (arg.startsWith("--cwd="))
      cwd = resolve(arg.slice("--cwd=".length));
    else if (arg === "--dry-run") dryRun = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  if (!shardSpec || !pkg) {
    console.error(
      "Usage: node scripts/go-test-shard.mjs --shard <i/n> --pkg <go-pkg> [--cwd <dir>] [--dry-run]",
    );
    process.exit(2);
  }

  const shard = parseShard(shardSpec);
  const listRes = spawnSync("go", ["test", "-list", "^Test", pkg], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (listRes.status !== 0) {
    process.stderr.write(
      listRes.stderr || listRes.stdout || "go test -list failed\n",
    );
    process.exit(listRes.status ?? 1);
  }

  const allTests = parseListedTests(listRes.stdout);
  if (allTests.length === 0) {
    console.error(`No tests discovered for ${pkg}`);
    process.exit(1);
  }
  const chosen = selectShard(allTests, shard);
  const regex = buildRunRegex(chosen);

  console.log(
    `[go-test-shard] ${pkg} shard ${shard.index}/${shard.total}: running ${chosen.length} of ${allTests.length} tests`,
  );

  if (dryRun) {
    console.log(
      JSON.stringify({
        pkg,
        shard,
        total: allTests.length,
        selected: chosen.length,
      }),
    );
    return;
  }

  const hasTimeout = extraGoArgs.some(
    (a) => a === "-timeout" || a.startsWith("-timeout="),
  );
  const runArgs = [
    "test",
    ...(hasTimeout ? [] : ["-timeout", "20m"]),
    ...extraGoArgs,
    "-run",
    regex,
    pkg,
  ];
  const res = spawnSync("go", runArgs, { cwd, stdio: "inherit" });
  process.exit(res.status ?? 1);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
