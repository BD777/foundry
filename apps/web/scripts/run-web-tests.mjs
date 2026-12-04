#!/usr/bin/env node
// Fast, structured Web test runner:
//   - Excludes turned-off legacy Issue/Evidence suites from the default daily
//     run (pass `--legacy` to run only them, `--all` to run everything, or
//     name any file explicitly to always run it).
//   - Loads pure-logic test files (no happy-dom / globalThis / env mutations)
//     in one shared Node process via `test/pure-batch.mjs` to eliminate ~100
//     redundant V8 boots, while keeping DOM/stateful tests isolated in parallel.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(scriptsDir, "..");
const testDir = join(webDir, "test");

const LEGACY_PATTERN = /^(?:issue|evidence)(?:[-.].*)?\.test\.mjs$/;
const ISOLATION_PATTERN =
  /happy-dom|new Window\(|globalThis\.|process\.env\.|localStorage|EventSource|mock\.timers|setupDom|installScopedDom|changeLanguage/;

const rawArgs = process.argv.slice(2);
let mode = "active"; // active | legacy | all
const explicitFiles = [];
const forwardedFlags = [];

for (const arg of rawArgs) {
  if (arg === "--legacy") {
    mode = "legacy";
  } else if (arg === "--all") {
    mode = "all";
  } else if (arg.startsWith("-")) {
    forwardedFlags.push(arg);
  } else {
    explicitFiles.push(arg);
  }
}

function discoverFiles() {
  if (explicitFiles.length > 0) {
    return explicitFiles.map((f) =>
      f.startsWith("test/") ? f : relative(webDir, resolve(webDir, f)),
    );
  }
  const all = readdirSync(testDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort();
  return all
    .filter((name) => {
      const isLegacy = LEGACY_PATTERN.test(name);
      if (mode === "legacy") return isLegacy;
      if (mode === "all") return true;
      return !isLegacy;
    })
    .map((name) => join("test", name));
}

function isPureLogicFile(relPath) {
  const source = readFileSync(join(webDir, relPath), "utf8");
  return !ISOLATION_PATTERN.test(source);
}

function runNodeTest(label, files, extraEnv = {}) {
  if (files.length === 0) return Promise.resolve({ label, code: 0, ms: 0 });
  return new Promise((done) => {
    const start = Date.now();
    const args = [
      "--import",
      "./test/register-bundler-resolve.mjs",
      "--test-timeout=120000",
      ...forwardedFlags,
      "--test",
      ...files,
    ];
    const child = spawn(process.execPath, args, {
      cwd: webDir,
      stdio: "inherit",
      env: { ...process.env, ...extraEnv },
    });
    child.on("close", (code) => {
      done({ label, code: code ?? 1, ms: Date.now() - start });
    });
  });
}

const files = discoverFiles();
if (files.length === 0) {
  console.log(`No web test files matched (mode=${mode}).`);
  process.exit(0);
}

if (explicitFiles.length > 0 && files.length <= 4) {
  const res = await runNodeTest("targeted", files);
  process.exit(res.code);
}

const pureFiles = [];
const isolatedFiles = [];
for (const file of files) {
  if (isPureLogicFile(file)) {
    pureFiles.push(file);
  } else {
    isolatedFiles.push(file);
  }
}

const started = Date.now();
const tasks = [];
if (pureFiles.length > 0) {
  tasks.push(
    runNodeTest(`pure (${pureFiles.length})`, ["test/pure-batch.mjs"], {
      FOUNDRY_WEB_PURE_FILES: JSON.stringify(
        pureFiles.map((f) => join(webDir, f)),
      ),
    }),
  );
}
if (isolatedFiles.length > 0) {
  tasks.push(runNodeTest(`isolated (${isolatedFiles.length})`, isolatedFiles));
}

const results = await Promise.all(tasks);
const failed = results.filter((r) => r.code !== 0);
const wallSec = ((Date.now() - started) / 1000).toFixed(2);
const breakdown = results
  .map((r) => `${r.label}: ${(r.ms / 1000).toFixed(1)}s`)
  .join(", ");

if (failed.length > 0) {
  console.error(`\nWeb tests FAILED in ${wallSec}s (${breakdown}).`);
  process.exit(1);
}
console.log(
  `\nWeb tests passed (${files.length} files, mode=${mode}) in ${wallSec}s (${breakdown}).`,
);
