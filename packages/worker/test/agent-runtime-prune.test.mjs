import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateRuntime,
  pruneRuntimeVersions,
} from "../dist/harness/agent-runtime/state.js";
import { updateAgentRuntime } from "../dist/harness/agent-runtime/update-controller.js";

function toolsRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "foundry-runtime-prune-"));
  const before = process.env.FOUNDRY_TOOLS_ROOT;
  process.env.FOUNDRY_TOOLS_ROOT = root;
  t.after(() => {
    if (before === undefined) delete process.env.FOUNDRY_TOOLS_ROOT;
    else process.env.FOUNDRY_TOOLS_ROOT = before;
    rmSync(root, { recursive: true, force: true });
  });
  return join(root, "agent-runtimes", "claude");
}

/** An install folder holding a CLI and/or an SDK, as the adapter lays them out. */
function install(runtimes, name, parts) {
  const folder = join(runtimes, name);
  const cli = join(folder, "cli", "claude");
  const sdk = join(folder, "sdk", "sdk.mjs");
  for (const part of parts) {
    const file = part === "cli" ? cli : sdk;
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, part);
  }
  return { cli, sdk };
}

const descriptor = (executable, sdkEntry, version) => ({
  executable,
  version,
  sdkEntry,
  sdkVersion: version,
  generation: version,
});

test("retention follows the descriptors' paths: the folder holding a reused CLI stays beside the SDK-only folders", (t) => {
  const runtimes = toolsRoot(t);
  const old = [
    "2.1.311-sdk-0.3.317",
    "2.1.311-sdk-0.3.318",
    "2.1.325-sdk-0.3.331",
  ];
  for (const name of old) install(runtimes, name, ["cli", "sdk"]);
  // 0.3.335 installed the CLI; the next two updates only added an SDK.
  const first = install(runtimes, "2.1.332-sdk-0.3.335", ["cli", "sdk"]);
  const second = install(runtimes, "2.1.332-sdk-0.3.336", ["sdk"]);
  const third = install(runtimes, "2.1.332-sdk-0.3.337", ["sdk"]);
  activateRuntime("claude", descriptor(first.cli, second.sdk, "0.3.336"));
  activateRuntime("claude", descriptor(first.cli, third.sdk, "0.3.337"));
  writeFileSync(join(runtimes, "README"), "not an install");
  mkdirSync(join(runtimes, "scratch-notes"));

  assert.deepEqual(pruneRuntimeVersions("claude"), old.slice().sort());

  for (const name of old) assert.equal(existsSync(join(runtimes, name)), false);
  for (const kept of [first.cli, first.sdk, second.sdk, third.sdk])
    assert.equal(existsSync(kept), true, kept);
  assert.equal(existsSync(join(runtimes, "README")), true);
  assert.equal(existsSync(join(runtimes, "scratch-notes")), true);
  assert.equal(existsSync(join(runtimes, "current.json")), true);
  assert.deepEqual(
    pruneRuntimeVersions("claude"),
    [],
    "a second pass is a no-op",
  );
});

test("an executable outside the managed root keeps every managed folder it does not name", (t) => {
  const runtimes = toolsRoot(t);
  const managed = install(runtimes, "1.0.0", ["cli", "sdk"]);
  const next = install(runtimes, "1.1.0", ["cli", "sdk"]);
  activateRuntime("claude", descriptor(managed.cli, managed.sdk, "1.0.0"));
  activateRuntime(
    "claude",
    descriptor("/opt/homebrew/bin/claude", next.sdk, "1.1.0"),
  );
  // current: system CLI + 1.1.0 SDK; previous: the whole 1.0.0 install.
  assert.deepEqual(pruneRuntimeVersions("claude"), []);
  activateRuntime(
    "claude",
    descriptor("/opt/homebrew/bin/claude", next.sdk, "1.1.0"),
  );
  // previous is now the system CLI + 1.1.0 SDK; 1.0.0 is superseded.
  assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
  assert.equal(existsSync(next.sdk), true);
});

test("nothing is removed without a readable current descriptor, or for another runtime", (t) => {
  const runtimes = toolsRoot(t);
  install(runtimes, "1.0.0", ["cli"]);
  assert.deepEqual(pruneRuntimeVersions("claude"), []);
  assert.equal(existsSync(join(runtimes, "1.0.0")), true);
  writeFileSync(join(runtimes, "current.json"), "{ truncated");
  assert.throws(() => pruneRuntimeVersions("claude"));
  assert.equal(existsSync(join(runtimes, "1.0.0")), true);
  assert.deepEqual(pruneRuntimeVersions("codex"), [], "no folder at all");
});

/** A tools root reached through an alias; install paths may use either spelling. */
function aliasedRoot(t) {
  const base = mkdtempSync(join(tmpdir(), "foundry-runtime-alias-"));
  const real = join(base, "real-tools");
  const alias = join(base, "alias-tools");
  mkdirSync(real);
  symlinkSync(real, alias, "dir");
  const before = process.env.FOUNDRY_TOOLS_ROOT;
  t.after(() => {
    if (before === undefined) delete process.env.FOUNDRY_TOOLS_ROOT;
    else process.env.FOUNDRY_TOOLS_ROOT = before;
    rmSync(base, { recursive: true, force: true });
  });
  const runtimes = (root) => join(root, "agent-runtimes", "claude");
  return { real, alias, runtimes };
}

for (const [rootSpelling, descriptorSpelling] of [
  ["alias", "real"],
  ["real", "alias"],
  ["alias", "alias"],
]) {
  test(`a symlinked tools root keeps the current install (root via ${rootSpelling}, descriptors via ${descriptorSpelling})`, (t) => {
    const roots = aliasedRoot(t);
    process.env.FOUNDRY_TOOLS_ROOT = roots[rootSpelling];
    // Installs are written, and their paths recorded, through the other spelling.
    const written = roots.runtimes(roots[descriptorSpelling]);
    const old = install(written, "1.0.0", ["cli", "sdk"]);
    const current = install(written, "1.2.0", ["cli", "sdk"]);
    const previous = install(written, "1.1.0", ["cli", "sdk"]);
    activateRuntime("claude", descriptor(previous.cli, previous.sdk, "1.1.0"));
    activateRuntime("claude", descriptor(current.cli, current.sdk, "1.2.0"));

    assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
    assert.equal(existsSync(old.cli), false);
    for (const kept of [current.cli, current.sdk, previous.cli, previous.sdk])
      assert.equal(existsSync(kept), true, kept);
  });
}

test("descriptors through an alias path of the install folder keep it", (t) => {
  const runtimes = toolsRoot(t);
  const old = install(runtimes, "1.0.0", ["cli"]);
  const real = install(runtimes, "1.1.0", ["cli", "sdk"]);
  const link = join(runtimes, "latest");
  symlinkSync(join(runtimes, "1.1.0"), link, "dir");
  activateRuntime(
    "claude",
    descriptor(
      join(link, "cli", "claude"),
      join(link, "sdk", "sdk.mjs"),
      "1.1.0",
    ),
  );
  // The link itself is not an install folder and is left alone.
  assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
  assert.equal(existsSync(old.cli), false);
  assert.equal(existsSync(real.cli), true);
  assert.equal(existsSync(link), true);
});

test("a descriptor naming a file that has since gone still keeps its folder", (t) => {
  const runtimes = toolsRoot(t);
  install(runtimes, "1.0.0", ["cli"]);
  const current = install(runtimes, "1.1.0", ["cli", "sdk"]);
  rmSync(current.cli);
  activateRuntime("claude", descriptor(current.cli, current.sdk, "1.1.0"));
  assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
  assert.equal(existsSync(join(runtimes, "1.1.0")), true);
});

test("folder names compare without regard to case (case-insensitive volumes)", (t) => {
  const runtimes = toolsRoot(t);
  install(runtimes, "1.0.0", ["cli"]);
  const current = install(runtimes, "2.0.0-Beta", ["cli", "sdk"]);
  // The descriptor spells the folder differently from the directory listing.
  activateRuntime(
    "claude",
    descriptor(
      current.cli.replace("2.0.0-Beta", "2.0.0-beta"),
      current.sdk.replace("2.0.0-Beta", "2.0.0-beta"),
      "2.0.0",
    ),
  );
  assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
  assert.equal(existsSync(current.cli), true);
});

test("a current install outside the managed root is not guessed about: nothing is removed", (t) => {
  const runtimes = toolsRoot(t);
  const old = install(runtimes, "1.0.0", ["cli", "sdk"]);
  const previous = install(runtimes, "1.1.0", ["cli", "sdk"]);
  const elsewhere = mkdtempSync(join(tmpdir(), "foundry-runtime-elsewhere-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const external = join(elsewhere, "claude");
  writeFileSync(external, "external");
  activateRuntime("claude", descriptor(previous.cli, previous.sdk, "1.1.0"));
  activateRuntime("claude", descriptor(external, undefined, "9.9.9"));
  assert.deepEqual(pruneRuntimeVersions("claude"), []);
  for (const kept of [old.cli, old.sdk, previous.cli, previous.sdk])
    assert.equal(existsSync(kept), true, kept);
});

test("a root reached through a symlink to elsewhere cannot make installs look outside", (t) => {
  const runtimes = toolsRoot(t);
  const current = install(runtimes, "1.1.0", ["cli", "sdk"]);
  const old = install(runtimes, "1.0.0", ["cli"]);
  // Both descriptors spelled through a different alias of the same real folder.
  const alias = `${runtimes}-alias`;
  symlinkSync(runtimes, alias, "dir");
  t.after(() => rmSync(alias, { force: true }));
  activateRuntime(
    "claude",
    descriptor(
      current.cli.replace(runtimes, alias),
      current.sdk.replace(runtimes, alias),
      "1.1.0",
    ),
  );
  assert.deepEqual(pruneRuntimeVersions("claude"), ["1.0.0"]);
  assert.equal(existsSync(old.cli), false);
  assert.equal(existsSync(current.cli), true);
});

function controller({ needed, maintain, busy = () => false, prune }) {
  let state;
  const events = [];
  const deps = {
    now: () => 1_000_000,
    read: () => state,
    write: (_id, s) => (state = { ...s }),
    maintain:
      maintain ??
      (async () => {
        events.push("gate");
        return () => events.push("release");
      }),
    busy,
  };
  const adapter = {
    id: "test-agent",
    inspect: async () => ({ current: "1.0.0", target: "1.1.0", needed }),
    update: async () => {
      events.push("update");
    },
    prune,
  };
  return { adapter, deps, events, state: () => state };
}

test("an up-to-date runtime is pruned under the maintenance gate", async () => {
  const f = controller({ needed: false });
  f.adapter.prune = () => {
    f.events.push("prune");
    return ["0.9.0"];
  };
  await updateAgentRuntime(f.adapter, f.deps);
  assert.deepEqual(f.events, ["gate", "prune", "release"]);
  assert.equal(f.state().state, "current");
});

test("pruning waits while agent work uses the runtime and never delays the check", async (t) => {
  let pruned = 0;
  const prune = () => (pruned++, []);
  const gateBusy = controller({
    needed: false,
    maintain: async () => undefined,
    prune,
  });
  await updateAgentRuntime(gateBusy.adapter, gateBusy.deps);
  const processBusy = controller({ needed: false, busy: () => true, prune });
  await updateAgentRuntime(processBusy.adapter, processBusy.deps);
  assert.equal(pruned, 0);
  assert.deepEqual(
    processBusy.events,
    ["gate", "release"],
    "the gate is released",
  );
  assert.equal(gateBusy.state().state, "current");
  assert.ok(gateBusy.state().nextCheckAt > 1_000_000);
});

test("a successful update prunes before the gate is released; a failed prune is logged and does not fail it", async (t) => {
  const ok = controller({ needed: true });
  ok.adapter.prune = () => {
    ok.events.push("prune");
    return [];
  };
  await updateAgentRuntime(ok.adapter, ok.deps);
  assert.deepEqual(ok.events, ["gate", "update", "prune", "release"]);

  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  t.after(() => (console.error = original));
  const broken = controller({ needed: true });
  broken.adapter.prune = () => {
    throw new Error("EACCES: permission denied");
  };
  await updateAgentRuntime(broken.adapter, broken.deps);
  assert.equal(broken.state().state, "current");
  assert.match(
    errors.join("\n"),
    /Pruning superseded test-agent runtime installs failed: .*EACCES/,
  );
  assert.deepEqual(broken.events, ["gate", "update", "release"]);
});

test("an adapter without pruning takes no extra gate", async () => {
  const f = controller({ needed: false });
  await updateAgentRuntime(f.adapter, f.deps);
  assert.deepEqual(f.events, []);
});
