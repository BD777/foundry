#!/usr/bin/env node
// Classifies changed repository paths into CI job booleans for `.github/workflows/verify.yml`.
// Fail-safe: unknown root/config files or non-PR events enable every job.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALL_TRUE = Object.freeze({
  contracts: true,
  web: true,
  worker: true,
  go_core: true,
  go: true,
  e2e: true,
});

const DOC_ONLY_PREFIXES = ["docs/", ".agents/"];
const DOC_ONLY_EXTS = [".md"];

function isDocOnly(path) {
  if (DOC_ONLY_PREFIXES.some((p) => path.startsWith(p))) return true;
  if (!path.includes("/") && DOC_ONLY_EXTS.some((ext) => path.endsWith(ext))) {
    return true;
  }
  return false;
}

export function classifyChangedPaths(paths) {
  const cleaned = [
    ...new Set((paths ?? []).map((p) => p.trim()).filter(Boolean)),
  ];
  if (cleaned.length === 0) return { ...ALL_TRUE };

  const out = {
    contracts: false,
    web: false,
    worker: false,
    go_core: false,
    go: false,
    e2e: false,
  };

  for (const p of cleaned) {
    if (isDocOnly(p)) continue;

    if (
      p === "package.json" ||
      p === "pnpm-lock.yaml" ||
      p === "pnpm-workspace.yaml" ||
      p.startsWith(".github/") ||
      p.startsWith("contracts/") ||
      p.startsWith("packages/protocol/")
    ) {
      return { ...ALL_TRUE };
    }

    if (p.startsWith("apps/web/")) {
      out.web = true;
      out.e2e = true;
      continue;
    }

    if (p.startsWith("packages/worker/")) {
      out.worker = true;
      out.contracts = true;
      // httpapi tests load packages/worker/dist for forwarder/CLI checks.
      out.go = true;
      out.e2e = true;
      continue;
    }

    if (p.startsWith("apps/server/")) {
      out.go_core = true;
      out.go = true;
      out.e2e = true;
      if (
        p.startsWith("apps/server/internal/store/") ||
        p.startsWith("apps/server/internal/httpapi/") ||
        p.startsWith("apps/server/internal/")
      ) {
        out.contracts = true;
      }
      continue;
    }

    if (p.startsWith("cases/")) {
      out.contracts = true;
      continue;
    }

    if (p.startsWith("scripts/")) {
      out.contracts = true;
      if (
        p.startsWith("scripts/e2e/") ||
        p === "scripts/ci-worker-restart.mjs" ||
        p === "scripts/lib/hermetic-stack.mjs"
      ) {
        out.e2e = true;
      }
      if (p === "scripts/go-test-shard.mjs") {
        out.go = true;
      }
      continue;
    }

    // Any unrecognized top-level file triggers the full matrix safely.
    return { ...ALL_TRUE };
  }

  return out;
}

function main() {
  const args = process.argv.slice(2);
  const all = args.includes("--all");
  const githubOutput = process.env.GITHUB_OUTPUT;

  let result;
  if (all) {
    result = { ...ALL_TRUE };
  } else {
    const files = args.filter((a) => !a.startsWith("--"));
    result = classifyChangedPaths(files);
  }

  for (const [key, value] of Object.entries(result)) {
    const line = `${key}=${value ? "true" : "false"}`;
    console.log(line);
    if (githubOutput) {
      appendFileSync(githubOutput, `${line}\n`);
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
