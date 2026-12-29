import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityExecutable,
  antigravityHome,
  antigravityInvocation,
  antigravityInvocationWithProxy,
  antigravityBinDir,
  bindAntigravityProfile,
  ensureMacOSKeychainAccess,
  prepareAntigravitySandbox,
  requireAntigravityLogin,
} from "../dist/harness/native/antigravity.js";
import { getSessionRuntimeRunner } from "../dist/session/runner/runtime-registry.js";
import {
  clearProviderProxy,
  setProviderProxy,
} from "../dist/platform/provider-proxy.js";
import { nativeSignIn } from "../dist/harness/native/native-sign-in.js";
import {
  antigravityCatalogProblem,
  antigravityHealth,
  clearAntigravityHealth,
  inspectAntigravity,
  readAntigravityCatalog,
  readAntigravityOfficialSkills,
} from "../dist/harness/native/antigravity-inspection.js";
import {
  officialSkills,
  refreshOfficialSkills,
} from "../dist/harness/official-skills.js";
import { providerHealthData } from "../dist/harness/provider-health.js";
import { installNativeCli } from "../dist/harness/native/native-cli-install.js";
import { nativeCliInstallCommands } from "../dist/harness/native/native-cli.js";
import { agentUpdateAdapters } from "../dist/harness/agent-runtime/registry.js";
import { acquireRuntime } from "../dist/harness/agent-runtime/maintenance.js";

test("the official installer targets Foundry's tools directory, and agy owns updates", () => {
  assert.match(
    nativeCliInstallCommands.antigravity,
    /https:\/\/antigravity\.google\/cli\/install\.sh \| bash -s -- --dir /,
  );
  assert.ok(nativeCliInstallCommands.antigravity.includes(antigravityBinDir()));
  assert.ok(
    agentUpdateAdapters.every((adapter) => adapter.id !== "antigravity"),
  );
});

test("macOS profile home symlinks Library/Keychains and security plist from real home", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-macos-kc-"));
  try {
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
    mkdirSync(join(realHome, "Library", "Preferences"), { recursive: true });
    writeFileSync(
      join(realHome, "Library", "Preferences", "com.apple.security.plist"),
      "plist",
    );
    mkdirSync(profileHome, { recursive: true });

    // No-op on non-darwin.
    ensureMacOSKeychainAccess(profileHome, realHome, "linux");
    assert.equal(existsSync(join(profileHome, "Library")), false);

    // Symlinks both paths idempotently on darwin.
    ensureMacOSKeychainAccess(profileHome, realHome, "darwin");
    ensureMacOSKeychainAccess(profileHome, realHome, "darwin");
    assert.equal(
      readlinkSync(join(profileHome, "Library", "Keychains")),
      join(realHome, "Library", "Keychains"),
    );
    assert.equal(
      readlinkSync(
        join(profileHome, "Library", "Preferences", "com.apple.security.plist"),
      ),
      join(realHome, "Library", "Preferences", "com.apple.security.plist"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity supports sandboxed execution and prepares host keyring/proxy handoff", async () => {
  assert.equal(getSessionRuntimeRunner("antigravity").supportsSandbox, true);

  const root = mkdtempSync(join(tmpdir(), "agy-sandbox-prep-"));
  const profileId = "agy_sandbox_test";
  const oldDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
  const oldSandboxHome = process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME;
  const oldBin = process.env.FOUNDRY_ANTIGRAVITY_BIN;
  const oldHttpsProxy = process.env.HTTPS_PROXY;
  try {
    const realHome = join(root, "real-home");
    const scratchHome = join(root, "scratch");
    mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
    mkdirSync(join(realHome, "Library", "Preferences"), { recursive: true });
    writeFileSync(
      join(realHome, "Library", "Preferences", "com.apple.security.plist"),
      "plist",
    );
    mkdirSync(scratchHome, { recursive: true });

    await assert.rejects(
      prepareAntigravitySandbox(profileId, scratchHome, realHome, "darwin"),
      /Sign in/,
    );

    bindAntigravityProfile(profileId);
    setProviderProxy(profileId, "http://127.0.0.1:17890");

    const darwin = await prepareAntigravitySandbox(
      profileId,
      scratchHome,
      realHome,
      "darwin",
    );
    const expectedSandboxHome = join(scratchHome, ".antigravity-home");
    assert.equal(
      darwin.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME,
      expectedSandboxHome,
    );
    assert.equal(darwin.env.HTTPS_PROXY, "http://127.0.0.1:17890/");
    assert.equal(
      readlinkSync(join(expectedSandboxHome, "Library", "Keychains")),
      join(realHome, "Library", "Keychains"),
    );
    assert.ok(
      darwin.protectedReadRoots.some((p) => p.endsWith("/Library/Keychains")),
    );
    assert.ok(
      darwin.protectedReadRoots.some((p) =>
        p.endsWith("/Library/Preferences/com.apple.security.plist"),
      ),
    );
    assert.deepEqual(darwin.connectSockets, []);

    const fakeBus = join(root, "session-bus");
    writeFileSync(fakeBus, "");
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${fakeBus}`;
    const linux = await prepareAntigravitySandbox(
      profileId,
      scratchHome,
      realHome,
      "linux",
    );
    assert.deepEqual(linux.connectSockets, [fakeBus]);
    assert.equal(linux.env.DBUS_SESSION_BUS_ADDRESS, `unix:path=${fakeBus}`);

    // Inside the sandbox child, login binding and proxy env come from the
    // host-prepared environment without touching ~/.foundry.
    bindAntigravityProfile(undefined);
    clearProviderProxy(profileId);
    process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME = expectedSandboxHome;
    process.env.FOUNDRY_ANTIGRAVITY_BIN = "/custom/bin/agy";
    process.env.HTTPS_PROXY = "http://127.0.0.1:17890";
    assert.equal(antigravityHome(profileId), expectedSandboxHome);
    assert.equal(antigravityExecutable(), "/custom/bin/agy");
    assert.doesNotThrow(() => requireAntigravityLogin(profileId));
    const sandboxed = await antigravityInvocationWithProxy(profileId);
    assert.equal(sandboxed.command, "/custom/bin/agy");
    assert.equal(sandboxed.env.HOME, expectedSandboxHome);
    assert.equal(sandboxed.env.HTTPS_PROXY, "http://127.0.0.1:17890");
  } finally {
    bindAntigravityProfile(undefined);
    clearProviderProxy(profileId);
    if (oldDbus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = oldDbus;
    if (oldSandboxHome === undefined)
      delete process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME;
    else process.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME = oldSandboxHome;
    if (oldBin === undefined) delete process.env.FOUNDRY_ANTIGRAVITY_BIN;
    else process.env.FOUNDRY_ANTIGRAVITY_BIN = oldBin;
    if (oldHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = oldHttpsProxy;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity uses profile-scoped ACP argv and a personal Google terminal login", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-login-test-"));
  const trap = join(root, "secret-read");
  const keyringOffline = join(root, "keyring-offline");
  const keyringLocked = join(root, "keyring-locked");
  // Allow only Secret Service metadata calls. A call to
  // secret-tool (or macOS security) would leave a trace even if it failed.
  writeFileSync(
    join(root, "dbus-send"),
    `#!/bin/sh
if test -e "${keyringOffline}"; then
  echo 'org.freedesktop.DBus.Error.ServiceUnknown' >&2
  exit 1
fi
case "$*" in
  *org.freedesktop.Secret.Service.ReadAlias*) echo 'object path "/org/freedesktop/secrets/collection/login"';;
  *org.freedesktop.DBus.Properties.Get*string:Locked)
    if test -e "${keyringLocked}"; then echo 'variant boolean true'; else echo 'variant boolean false'; fi;;
  *) exit 1;;
esac
`,
    { mode: 0o755 },
  );
  for (const tool of ["secret-tool", "security"])
    writeFileSync(join(root, tool), `#!/bin/sh\ntouch "${trap}"\nexit 1\n`, {
      mode: 0o755,
    });
  const oldPath = process.env.PATH;
  process.env.PATH = root + ":" + oldPath;
  const id = "agy_profile1";
  const home = antigravityHome(id);
  const launch = antigravityInvocation(id);
  assert.deepEqual(launch.args, [
    "acp",
    "--gemini-dir",
    join(home, ".gemini"),
    "--app-data-dir",
    "antigravity-cli",
  ]);
  assert.throws(() => antigravityInvocation("../other"), /Invalid/);
  assert.notEqual(home, antigravityHome("agy_profile2"));
  assert.equal(launch.env.GEMINI_API_KEY, undefined);
  assert.equal(launch.env.AGY_ADC_AUTH, undefined);
  const log = join(root, "protocol.jsonl");
  mkdirSync(antigravityBinDir(), { recursive: true });
  writeFileSync(
    launch.command,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("1.5.15");
else if (args[0] === "models") {
  const problem = ${JSON.stringify(join(root, "models-problem"))};
  if (require("node:fs").existsSync(problem)) {
    console.error("Fetching available models...\\n\\u001b[31mError: " + require("node:fs").readFileSync(problem, "utf8") + "\\u001b[0m");
    process.exit(1);
  }
  console.log("available");
}
else if (args[0] === "usage") console.log(JSON.stringify({
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75, reset_time: "2030-01-01T00:00:00Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.6, reset_time: "2030-01-01T05:00:00Z" }
          ]
        }
      ]
    }
  }
}));
else if (args.at(-1) === "--login") {
  console.log("  https://accounts.google.com/o/oauth2/auth?state=fixture");
  process.stdin.once("data", data => process.exit(data.toString().trim() === "fixture-code" ? 0 : 1));
} else {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  lines.on("line", line => {
    require("node:fs").appendFileSync(${JSON.stringify(log)}, line+"\\n");
    const m = JSON.parse(line);
    const result = m.method === "initialize" ? {protocolVersion:1,agentCapabilities:{auth:{logout:{}}}}
      : m.method === "session/new" ? {sessionId:"s",configOptions:[
        {category:"model",id:"model",currentValue:"gemini-4-neon",options:[
          {value:"gemini-4-neon",name:"Gemini 4 Neon"},
          {value:"gemini-4-carbon",name:"Gemini 4 Carbon"},
          {value:"gemini-pro-orchestrator",name:"Orchestrator (Carbon)"}
        ]},
        {category:"thought_level",id:"thought_level",currentValue:"high",options:[
          {value:"low"},{value:"medium"},{value:"high"},{value:"xhigh"}
        ]}
      ]}
      : m.method === "session/set_config_option" && m.params?.value === "gemini-4-carbon" ? {configOptions:[
        {category:"model",id:"model",currentValue:"gemini-4-carbon"},
        {category:"thought_level",id:"thought_level",currentValue:"high",options:[
          {value:"low"},{value:"medium"},{value:"high"}
        ]}
      ]}
      : m.method === "session/set_config_option" && m.params?.value === "gemini-pro-orchestrator" ? {configOptions:[
        {category:"model",id:"model",currentValue:"gemini-pro-orchestrator"}
      ]} : {};
    console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result}));
    if (m.method === "session/new") {
      console.log(JSON.stringify({
        jsonrpc:"2.0",
        method:"session/update",
        params:{
          sessionId:"s",
          update:{
            sessionUpdate:"available_commands_update",
            availableCommands:[
              {name:"plan",description:"Plan before executing"},
              {name:"agy-customizations",description:"Guide to customizations"}
            ]
          }
        }
      }));
    }
  });
}
`,
    { mode: 0o755 },
  );
  const step = (action, input) =>
    nativeSignIn({
      runtime: "antigravity",
      profileId: id,
      operationId: "operation-1234567890",
      action,
      input,
    });
  try {
    const install = await installNativeCli("antigravity");
    assert.equal(install.ok, true);
    assert.match(install.log, /manages its own updates/);
    if (process.platform === "linux") {
      writeFileSync(keyringOffline, "");
      const blocked = await step("begin");
      assert.equal(blocked.status, "failed");
      assert.match(blocked.error, /Linux (keyring|Secret Service)/);
      assert.equal(blocked.verificationUrl, undefined);
      assert.deepEqual(await step("poll"), blocked);
      rmSync(keyringOffline);
      writeFileSync(keyringLocked, "");
      const locked = await step("begin");
      assert.equal(locked.status, "failed");
      assert.match(locked.error, /Unlock the default Linux keyring/);
      assert.equal((await inspectAntigravity(id)).status, "unavailable");
      rmSync(keyringLocked);
    }
    const busy = await acquireRuntime("antigravity");
    try {
      await assert.rejects(step("begin"), /active/);
    } finally {
      busy();
    }
    const pending = await step("begin");
    assert.equal(pending.codeEntry, true);
    assert.equal(
      new URL(pending.verificationUrl).hostname,
      "accounts.google.com",
    );
    await step("input", "fixture-code");
    let end;
    for (let i = 0; i < 100; i++) {
      end = await step("poll");
      if (end.status !== "pending") break;
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(end.status, "complete");
    requireAntigravityLogin(id);
    assert.throws(() => requireAntigravityLogin("agy_profile2"), /Sign in/);
    assert.deepEqual(await readAntigravityCatalog(id), [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "high",
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
      },
      {
        id: "gemini-pro-orchestrator",
        label: "Orchestrator (Carbon)",
      },
    ]);
    assert.deepEqual(await readAntigravityOfficialSkills(id), [
      { name: "plan", description: "Plan before executing" },
      { name: "agy-customizations", description: "Guide to customizations" },
    ]);
    assert.equal(await refreshOfficialSkills(["antigravity"]), true);
    assert.deepEqual(officialSkills("antigravity"), [
      { name: "plan", description: "Plan before executing" },
      { name: "agy-customizations", description: "Guide to customizations" },
    ]);
    const agyHealthRow = providerHealthData().find(
      (row) => row.provider === "antigravity",
    );
    assert.deepEqual(agyHealthRow?.officialSkills, [
      { name: "plan", description: "Plan before executing" },
      { name: "agy-customizations", description: "Guide to customizations" },
    ]);
    const inspected = await inspectAntigravity(id);
    assert.equal(inspected.status, "verified");
    assert.equal(inspected.quotaStatus, "supported");
    assert.deepEqual(
      inspected.usage.map((u) => [u.id, u.usedPercent, u.windowMinutes]),
      [
        ["gemini-5h", 40, 300],
        ["gemini-weekly", 25, 10080],
      ],
    );
    // Any chat's account check has every login read again. A working one
    // stays usable meanwhile: the composer sends nothing to an unavailable one.
    clearAntigravityHealth();
    assert.equal(antigravityHealth(id).status, "healthy");
    // What agy itself says about the account is what the person reads.
    writeFileSync(
      join(root, "models-problem"),
      "Eligibility check failed: This account is not eligible for Antigravity.",
    );
    const ineligible = await inspectAntigravity(id);
    assert.equal(ineligible.status, "unavailable");
    assert.equal(
      ineligible.message,
      "Antigravity: Eligibility check failed: This account is not eligible for Antigravity.",
    );
    clearAntigravityHealth();
    assert.match(antigravityHealth(id).statusDetail, /^Checking/);
    for (let i = 0; i < 200; i++) {
      if (!/^Checking/.test(antigravityHealth(id).statusDetail)) break;
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.match(antigravityHealth(id).statusDetail, /not eligible/);
    assert.match(antigravityCatalogProblem("", true), /did not answer in time/);
    assert.match(
      antigravityCatalogProblem("panic", false),
      /could not read the model catalog/,
    );
    await step("sign_out");
    assert.throws(() => requireAntigravityLogin(id), /Sign in/);
    assert.ok(!readFileSync(log, "utf8").includes("fixture-code"));
    assert.equal(existsSync(trap), false);
  } finally {
    await step("dismiss");
    process.env.PATH = oldPath;
  }
});
