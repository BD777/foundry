import test from "node:test";
import assert from "node:assert/strict";
import { classifyChangedPaths } from "./ci-changes.mjs";

test("docs-only changes skip all heavy jobs", () => {
  assert.deepEqual(
    classifyChangedPaths([
      "docs/devlog/DEV-353-test-regression-overhaul.md",
      "README.md",
      "AGENTS.md",
    ]),
    {
      contracts: false,
      web: false,
      worker: false,
      go_core: false,
      go: false,
      e2e: false,
    },
  );
});

test("web-only changes run web and e2e only", () => {
  assert.deepEqual(classifyChangedPaths(["apps/web/src/app/app.tsx"]), {
    contracts: false,
    web: true,
    worker: false,
    go_core: false,
    go: false,
    e2e: true,
  });
});

test("server-only changes run go, contracts, and e2e but skip web and worker", () => {
  assert.deepEqual(
    classifyChangedPaths(["apps/server/internal/sqlitestore/store.go"]),
    {
      contracts: true,
      web: false,
      worker: false,
      go_core: true,
      go: true,
      e2e: true,
    },
  );
});

test("worker-only changes run worker, contracts, httpapi go, and e2e but skip web and go_core", () => {
  assert.deepEqual(classifyChangedPaths(["packages/worker/src/cli.ts"]), {
    contracts: true,
    web: false,
    worker: true,
    go_core: false,
    go: true,
    e2e: true,
  });
});

test("shared protocol, contracts, workflow, or unknown root files trigger all jobs", () => {
  for (const file of [
    "packages/protocol/src/index.ts",
    "contracts/foundry.openapi.yaml",
    ".github/workflows/verify.yml",
    "package.json",
    "unknown-root-config.toml",
  ]) {
    assert.deepEqual(classifyChangedPaths([file]), {
      contracts: true,
      web: true,
      worker: true,
      go_core: true,
      go: true,
      e2e: true,
    });
  }
});
