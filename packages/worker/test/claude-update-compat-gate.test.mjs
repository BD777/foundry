import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import {
  checkClaudeBuildsWith,
  installManagedRuntime,
  nativeUpdateAdapter,
} from "../dist/harness/agent-runtime/adapters.js";
import { setRuntimeOwnerProvider } from "../dist/harness/agent-runtime/maintenance.js";
import {
  activateRuntime,
  runtimeDescriptor,
  runtimeUpdateState,
} from "../dist/harness/agent-runtime/state.js";
import { updateAgentRuntime } from "../dist/harness/agent-runtime/update-controller.js";
import { clearNativeCliCache } from "../dist/harness/native/native-cli.js";
import { verifyClaudeExternalConnections } from "../dist/session/provider-check.js";

const testOwner = {
  pid: process.pid,
  startTime: `test:${process.pid}:${randomUUID()}`,
};
setRuntimeOwnerProvider({
  current: () => testOwner,
  startTime: (pid) => (pid === process.pid ? testOwner.startTime : undefined),
});

function writeExecutable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/**
 * A device on Claude Code 2.1.352 with one Limen connection, a registry that
 * publishes `published`, and a gateway that answers 422 to `refused`.
 */
function device(t, refused) {
  const root = mkdtempSync(join(tmpdir(), "foundry-claude-compat-gate-"));
  const before = {
    PATH: process.env.PATH,
    FOUNDRY_TOOLS_ROOT: process.env.FOUNDRY_TOOLS_ROOT,
    FOUNDRY_STATE_ROOT: process.env.FOUNDRY_STATE_ROOT,
    FOUNDRY_CLAUDE_BIN: process.env.FOUNDRY_CLAUDE_BIN,
  };
  const fetchBefore = globalThis.fetch;
  const warnBefore = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  checkClaudeBuildsWith(verifyClaudeExternalConnections);

  t.after(() => {
    checkClaudeBuildsWith(undefined);
    console.warn = warnBefore;
    globalThis.fetch = fetchBefore;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearNativeCliCache();
    rmSync(root, { recursive: true, force: true });
  });

  process.env.FOUNDRY_STATE_ROOT = join(root, "state");
  process.env.FOUNDRY_TOOLS_ROOT = join(root, "tools");
  delete process.env.FOUNDRY_CLAUDE_BIN;
  mkdirSync(process.env.FOUNDRY_STATE_ROOT, { recursive: true });
  mkdirSync(process.env.FOUNDRY_TOOLS_ROOT, { recursive: true });

  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  process.env.PATH = [bin, dirname(process.execPath), before.PATH ?? ""]
    .filter(Boolean)
    .join(delimiter);

  const activeDir = join(
    process.env.FOUNDRY_TOOLS_ROOT,
    "agent-runtimes",
    "claude",
    "2.1.352-sdk-0.3.352",
  );
  mkdirSync(activeDir, { recursive: true });
  const activeClaude = join(activeDir, "claude");
  writeExecutable(
    activeClaude,
    `#!${process.execPath}\nconsole.log("2.1.352 (Claude Code)");\n`,
  );
  const activeSdk = join(activeDir, "sdk.mjs");
  activateRuntime("claude", {
    executable: activeClaude,
    version: "2.1.352",
    sdkEntry: activeSdk,
    sdkVersion: "0.3.352",
    generation: "gen-352",
  });
  const helperPath = join(root, "limen-helper.mjs");
  writeExecutable(
    helperPath,
    `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const req = JSON.parse(line);
  console.log(JSON.stringify({
    protocol: req.protocol,
    identity: req.identity,
    environment: {
      set: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:19999",
        CLAUDE_CODE_OAUTH_TOKEN: "limen-secret-token-12345",
      },
      unset: [],
    },
  }));
});
rl.once("close", () => process.exit(0));
`,
  );

  writeFileSync(
    join(process.env.FOUNDRY_STATE_ROOT, "extension-model-providers.json"),
    JSON.stringify({
      providers: [
        {
          id: "limen_default",
          label: "Limen · default",
          runtime: "claude",
          model: "sonnet",
          models: ["sonnet", "opus"],
          externalConnection: {
            executable: helperPath,
            args: [],
            identity: "limen:default",
          },
          connector: {
            kind: "limen",
            label: "Limen",
            extensionId: "limen",
          },
        },
      ],
    }),
  );

  const probeLog = join(root, "probes.jsonl");
  const npmLog = join(root, "npm.jsonl");

  const fakeSdkSource = `
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function query(input) {
  const opts = input.options ?? {};
  const cli = opts.pathToClaudeCodeExecutable;
  const versionLine = execFileSync(cli, ["--version"], { encoding: "utf8" }).trim();
  const q = (async function* () {
    appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({
      versionLine,
      baseUrl: opts.env?.ANTHROPIC_BASE_URL,
      disableAutoupdater: opts.env?.DISABLE_AUTOUPDATER,
    }) + "\\n");
    if (${JSON.stringify(refused)}.some((v) => versionLine.startsWith(v))) {
      yield {
        type: "result",
        subtype: "success",
        is_error: true,
        result: "API Error: 422 this Claude Code isn't verified on this gateway yet.",
      };
      return;
    }
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "OK",
    };
  })();
  q.supportedModels = async () => [{ value: "sonnet" }];
  q.close = () => {};
  return q;
}
`;

  writeFileSync(activeSdk, fakeSdkSource);

  writeExecutable(
    join(bin, "npm"),
    `#!${process.execPath}
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
const spec = args.at(-1);
const splitAt = spec.lastIndexOf("@");
const pkg = spec.slice(0, splitAt);
const ver = spec.slice(splitAt + 1);
appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify({ pkg, ver }) + "\\n");
if (pkg === "@anthropic-ai/claude-code") {
  const binDir = join(prefix, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const exe = join(binDir, "claude");
  writeFileSync(exe, "#!" + process.execPath + "\\nconsole.log(" + JSON.stringify(ver + " (Claude Code)") + ");\\n");
  chmodSync(exe, 0o755);
} else if (pkg === "@anthropic-ai/claude-agent-sdk") {
  const pkgDir = join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: "sdk-root", private: true }));
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version: ver, type: "module", main: "index.mjs" }));
  writeFileSync(join(pkgDir, "index.mjs"), ${JSON.stringify(fakeSdkSource)});
}
`,
  );

  const published = { cli: "2.1.353", sdk: "0.3.353" };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("@anthropic-ai/claude-code/stable")) {
      return new Response(JSON.stringify({ version: published.cli }), {
        status: 200,
      });
    }
    if (target.includes("@anthropic-ai/claude-agent-sdk/latest")) {
      return new Response(JSON.stringify({ version: published.sdk }), {
        status: 200,
      });
    }
    throw new Error(`unexpected fetch ${target}`);
  };

  clearNativeCliCache();
  const adapter = nativeUpdateAdapter("claude");
  let now = 10_000_000;
  const lines = (file) =>
    existsSync(file)
      ? readFileSync(file, "utf8").trim().split("\n").map(JSON.parse)
      : [];
  return {
    published,
    warnings,
    probes: () => lines(probeLog),
    installs: () => lines(npmLog).length,
    installed: (name) =>
      existsSync(
        join(process.env.FOUNDRY_TOOLS_ROOT, "agent-runtimes", "claude", name),
      ),
    async update() {
      now += 7 * 60 * 60_000;
      await updateAgentRuntime(adapter, { now: () => now, busy: () => false });
    },
  };
}

test("a version the gateway refuses is not activated, and the next one is", async (t) => {
  const it = device(t, ["2.1.353"]);
  const before = runtimeDescriptor("claude");

  await it.update();
  assert.deepEqual(runtimeDescriptor("claude"), before);
  const state = runtimeUpdateState("claude");
  assert.equal(state.state, "failed");
  assert.equal(state.current, "2.1.352");
  assert.equal(state.incompatibleTarget, "2.1.353");
  assert.match(state.detail, /^Limen · default does not work .*422/);
  assert.equal(it.installed("2.1.353-sdk-0.3.353"), false);
  // The new build was refused, and the current one answers.
  assert.deepEqual(
    it.probes().map((probe) => probe.versionLine),
    ["2.1.353 (Claude Code)", "2.1.352 (Claude Code)"],
  );
  assert.equal(it.probes()[0].baseUrl, "http://127.0.0.1:19999");
  assert.equal(it.probes()[0].disableAutoupdater, "1");

  // A new SDK does not make the same version worth another try.
  const installs = it.installs();
  it.published.sdk = "0.3.354";
  await it.update();
  assert.deepEqual(runtimeDescriptor("claude"), before);
  assert.equal(it.probes().length, 2);
  assert.equal(it.installs(), installs);

  it.published.cli = "2.1.354";
  await it.update();
  assert.equal(runtimeDescriptor("claude").version, "2.1.354");
  assert.equal(it.probes().length, 3);
  assert.equal(runtimeUpdateState("claude").incompatibleTarget, undefined);

  // The same Claude Code with a newer SDK asks the gateway nothing.
  it.published.sdk = "0.3.355";
  await it.update();
  assert.equal(runtimeDescriptor("claude").sdkVersion, "0.3.355");
  assert.equal(it.probes().length, 3);
});

test("a gateway that fails with the current version too does not hold the update back", async (t) => {
  const it = device(t, ["2.1.352", "2.1.353"]);
  await it.update();
  assert.equal(runtimeDescriptor("claude").version, "2.1.353");
  assert.equal(runtimeUpdateState("claude").state, "current");
  assert.match(it.warnings.join("\n"), /updating anyway: .*422/);
});

test("an install the person asked for is not held back", async (t) => {
  const it = device(t, ["2.1.353"]);
  assert.equal(await installManagedRuntime("claude"), "2.1.353");
  assert.equal(runtimeDescriptor("claude").version, "2.1.353");
  assert.equal(it.probes().length, 0);
});
