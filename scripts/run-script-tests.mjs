#!/usr/bin/env node
// Runs the repository's script self-tests (pa-eval helpers, lock helpers,
// remote-check helpers) in one command so CI catches drift in tooling scripts.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const nodeTests = [
  "scripts/assistant-trial-readings.test.mjs",
  "scripts/ci-changes.test.mjs",
  "scripts/go-test-shard.test.mjs",
  "scripts/runner-trim.test.mjs",
  "scripts/pa-eval-connection-relay.test.mjs",
  "scripts/pa-eval-fixture.test.mjs",
  "scripts/pa-eval-journal.test.mjs",
  "scripts/pa-eval-parallel.test.mjs",
  "scripts/pa-eval-score.test.mjs",
  "scripts/test-remote-fetch-adapt.mjs",
  "scripts/test-remote-ops.mjs",
  "scripts/test-remote-fetch-retry.mjs",
];

// fdy-lock and deploy-dev.sh are the dev Server host's (Linux) lanes: they
// rest on util-linux flock/lslocks and GNU sha256sum, which macOS lacks, so
// their tests belong to Linux runners only.
const linuxOnly = { platforms: ["linux"] };
const shellTests = [
  ["scripts/test-deploy-lock-args.sh", linuxOnly],
  ["scripts/test-fdy-lock.sh", linuxOnly],
  ["scripts/test-remote-lease-release.sh"],
  ["scripts/test-remote-lease-lost.sh"],
  ["scripts/test-remote-runner-fallback.sh"],
  ["scripts/test-remote-slot-contention.sh"],
];

let failed = false;

const nodeRun = spawnSync(process.execPath, ["--test", ...nodeTests], {
  cwd: root,
  stdio: "inherit",
});
if (nodeRun.status !== 0) failed = true;

if (process.platform !== "win32") {
  for (const [script, { platforms } = {}] of shellTests) {
    if (platforms && !platforms.includes(process.platform)) {
      console.log(
        `not run on ${process.platform}: ${script} (${platforms.join(", ")} tool)`,
      );
      continue;
    }
    const res = spawnSync("bash", [script], { cwd: root, stdio: "inherit" });
    if (res.status !== 0) {
      console.error(`FAILED: ${script}`);
      failed = true;
    }
  }
}

process.exit(failed ? 1 : 0);
