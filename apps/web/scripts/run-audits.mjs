#!/usr/bin/env node
// Runs all Web UI static audits in parallel (instead of chaining 15 separate
// `pnpm` invocations sequentially) and prints a concise summary. Individual
// `pnpm audit:*` scripts remain runnable on their own.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(scriptsDir, "..");

const audits = [
  ["buttons", "scripts/audit-buttons.mjs"],
  ["native-controls", "scripts/audit-native-controls.mjs"],
  ["app-boundary", "scripts/audit-app-boundary.mjs"],
  ["component-boundaries", "scripts/audit-component-boundaries.mjs"],
  ["feature-architecture", "scripts/audit-feature-architecture.mjs"],
  ["inline-styles", "scripts/audit-inline-styles.mjs"],
  ["css", "scripts/audit-css-constraints.mjs"],
  ["v3-layout", "scripts/audit-v3-layout-contract.mjs"],
  ["state-layout", "scripts/audit-state-layout.mjs"],
  ["web-entry", "scripts/audit-web-entry.mjs"],
  ["copy", "scripts/audit-copy.mjs"],
  ["feedback", "scripts/audit-feedback.mjs"],
  ["style-invariants", "scripts/audit-style-invariants.mjs"],
  ["component-system", "scripts/audit-component-system.mjs"],
  ["hints", "scripts/audit-hints.mjs"],
  ["relative-time", "scripts/audit-relative-time.mjs"],
  ["live-reads", "scripts/audit-live-reads.mjs"],
];

function runAudit([name, script]) {
  return new Promise((resolveAudit) => {
    const start = Date.now();
    const child = spawn(process.execPath, [script], {
      cwd: webDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      resolveAudit({
        name,
        script,
        code: code ?? 1,
        ms: Date.now() - start,
        stdout,
        stderr,
      });
    });
  });
}

const started = Date.now();
const results = await Promise.all(audits.map(runAudit));
const failed = results.filter((r) => r.code !== 0);

if (failed.length > 0) {
  for (const item of failed) {
    console.error(`\n=== audit:${item.name} FAILED (${item.ms}ms) ===`);
    if (item.stdout.trim()) console.error(item.stdout.trimEnd());
    if (item.stderr.trim()) console.error(item.stderr.trimEnd());
  }
  console.error(
    `\nUI audits failed: ${failed.length}/${results.length} failed in ${((Date.now() - started) / 1000).toFixed(2)}s.`,
  );
  process.exit(1);
}

console.log(
  `All ${results.length} UI audits passed in ${((Date.now() - started) / 1000).toFixed(2)}s.`,
);
