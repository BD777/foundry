import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { installNativeCli } from "../dist/harness/native/native-cli-install.js";
import { checkCodexBuildsWith } from "../dist/harness/agent-runtime/adapters.js";
import { verifyCodexCompatibility } from "../dist/session/runner/codex-compatibility.js";
import {
  clearNativeCliCache,
  nativeCli,
  nativeCliWithUpdate,
} from "../dist/harness/native/native-cli.js";
import { currentPlatformHost } from "../dist/platform/host/index.js";
import { fakeCodexAppServer } from "./fake-codex-app-server.mjs";
import {
  runtimeDescriptor,
  runtimeUpdateState,
} from "../dist/harness/agent-runtime/state.js";

checkCodexBuildsWith(verifyCodexCompatibility);

const isWindows = process.platform === "win32";

/**
 * A device without Codex: PATH holds only node and a fake npm (plus Windows
 * system shells on win32) that "installs" a Codex answering --version and
 * model/list, and the official release metadata is stubbed. Nothing leaves
 * the machine.
 */
function missingCodexDevice(t, { npmFails = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "foundry-missing-runtime-"));
  const before = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    FOUNDRY_TOOLS_ROOT: process.env.FOUNDRY_TOOLS_ROOT,
    FOUNDRY_CODEX_BIN: process.env.FOUNDRY_CODEX_BIN,
    CODEX_CLI_PATH: process.env.CODEX_CLI_PATH,
    FOUNDRY_ANTIGRAVITY_BIN: process.env.FOUNDRY_ANTIGRAVITY_BIN,
    FOUNDRY_NATIVE_CLI_INSTALL_COMMAND:
      process.env.FOUNDRY_NATIVE_CLI_INSTALL_COMMAND,
  };
  const fetchBefore = globalThis.fetch;
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    globalThis.fetch = fetchBefore;
    clearNativeCliCache();
    currentPlatformHost.removeTree(root);
  });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pathParts = [bin, dirname(process.execPath)];
  if (isWindows) {
    const sysRoot =
      currentPlatformHost.getEnv(process.env, "SystemRoot") ?? "C:\\Windows";
    pathParts.push(
      join(sysRoot, "System32"),
      join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
    );
  }
  process.env.PATH = pathParts.join(delimiter);
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  process.env.HOME = fakeHome;
  if (isWindows) {
    process.env.USERPROFILE = fakeHome;
    process.env.APPDATA = join(fakeHome, "AppData", "Roaming");
    process.env.LOCALAPPDATA = join(fakeHome, "AppData", "Local");
  }
  process.env.FOUNDRY_TOOLS_ROOT = join(root, "tools");
  for (const key of [
    "FOUNDRY_CODEX_BIN",
    "CODEX_CLI_PATH",
    "FOUNDRY_ANTIGRAVITY_BIN",
    "FOUNDRY_NATIVE_CLI_INSTALL_COMMAND",
  ])
    delete process.env[key];
  const codex = fakeCodexAppServer({ version: "1.1.0" });
  const fakeNpmScript = npmFails
    ? `if(process.argv.includes('--version')){console.log('10.0.0');process.exit(0);}console.error('npm error network registry unreachable');process.exit(1);`
    : `if(process.argv.includes('--version')){console.log('10.0.0');process.exit(0);}const fs=require('node:fs'),p=require('node:path');const a=process.argv.slice(2);const prefix=a[a.indexOf('--prefix')+1];const dir=p.join(prefix,'node_modules','.bin');fs.mkdirSync(dir,{recursive:true});if(process.platform==='win32'){const pkgBin=p.join(prefix,'node_modules','@openai','codex','bin');fs.mkdirSync(pkgBin,{recursive:true});fs.writeFileSync(p.join(pkgBin,'codex.js'),${JSON.stringify(codex)});fs.writeFileSync(p.join(dir,'codex.cmd'),'@echo off\\r\\n"'+process.execPath+'" "%~dp0\\\\..\\\\@openai\\\\codex\\\\bin\\\\codex.js" %*\\r\\n');}else{fs.writeFileSync(p.join(dir,'codex'),${JSON.stringify(codex)},{mode:0o755});}`;
  if (isWindows) {
    const fakeNpmJs = join(root, "fake-npm.cjs");
    writeFileSync(fakeNpmJs, fakeNpmScript);
    writeFileSync(
      join(bin, "npm.cmd"),
      `@echo off\r\n"${process.execPath}" "${fakeNpmJs}" %*\r\n`,
    );
  } else {
    writeFileSync(join(bin, "npm"), `#!${process.execPath}\n${fakeNpmScript}`, {
      mode: 0o755,
    });
  }
  globalThis.fetch = async (url) => {
    assert.match(
      String(url),
      /^https:\/\/registry\.npmjs\.org\/@openai\/codex\//,
    );
    return new Response(JSON.stringify({ version: "1.1.0" }), { status: 200 });
  };
  clearNativeCliCache();
  return root;
}

test("a missing runtime installs as a Foundry-managed copy, reporting progress as it goes", async (t) => {
  const root = missingCodexDevice(t);
  assert.equal(nativeCli("codex").installed, false);
  assert.equal(nativeCli("codex").update, undefined);
  const seen = [];
  const result = await installNativeCli("codex", {
    onProgress: () => seen.push(nativeCliWithUpdate("codex").update?.state),
  });
  assert.equal(result.ok, true, result.log);
  assert.equal(result.cli.installed, true);
  assert.equal(result.cli.version, "1.1.0");
  // Started: the still-missing runtime says it is installing. Ended: current.
  assert.deepEqual(seen, ["updating", "current"]);
  const descriptor = runtimeDescriptor("codex");
  assert.equal(descriptor.version, "1.1.0");
  assert.ok(descriptor.executable.startsWith(join(root, "tools")));
  assert.equal(runtimeUpdateState("codex").install, undefined);
});

test("a failed install stays visible on the missing runtime with its reason", async (t) => {
  missingCodexDevice(t, { npmFails: true });
  const result = await installNativeCli("codex");
  assert.equal(result.ok, false);
  assert.match(result.log, /registry unreachable/);
  const cli = nativeCliWithUpdate("codex");
  assert.equal(cli.installed, false);
  assert.equal(cli.update?.state, "failed");
  assert.match(cli.update?.detail ?? "", /registry unreachable/);
});

test("two requests for the same install share one run", async (t) => {
  missingCodexDevice(t);
  const [a, b] = await Promise.all([
    installNativeCli("codex"),
    installNativeCli("codex"),
  ]);
  assert.equal(a, b);
  assert.equal(a.ok, true, a.log);
});

test("a pinned runtime is not replaced; the answer says why", async (t) => {
  const root = missingCodexDevice(t);
  process.env.FOUNDRY_CODEX_BIN = join(root, "nowhere", "codex");
  clearNativeCliCache();
  const result = await installNativeCli("codex");
  assert.equal(result.ok, false);
  assert.match(result.log, /pinned/);
  assert.equal(runtimeDescriptor("codex"), undefined);
});

test("an npm failure reads as npm's own error, not its pointer to a debug log", async () => {
  const { installFailureReason } =
    await import("../dist/harness/native/native-cli-install.js");
  assert.equal(
    installFailureReason(
      "Error: Command failed: npm install --prefix /x @openai/codex@1.1.0\nnpm error code ECONNREFUSED\nnpm error syscall connect\nnpm error errno ECONNREFUSED\nnpm error FetchError: request to https://registry.npmjs.org/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9\nnpm error     at ClientRequest.<anonymous> (/usr/lib/x.js:1:1)\nnpm error A complete log of this run can be found in: /home/u/.npm/_logs/x.log",
    ),
    "FetchError: request to https://registry.npmjs.org/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
  );
});

test("a missing Codex makes its profiles unavailable, not merely signed out", async (t) => {
  missingCodexDevice(t);
  const { providerHealthData } =
    await import("../dist/harness/provider-health.js");
  const codex = providerHealthData().find((row) => row.provider === "codex");
  assert.equal(codex.status, "unavailable");
  assert.match(codex.statusDetail, /Codex is not installed/);
  assert.equal(codex.cli.installed, false);
});

test("officialInstall runs through PowerShell on Windows and /bin/sh on POSIX", async (t) => {
  const root = missingCodexDevice(t);
  const target = isWindows
    ? join(root, "bin", "agy.cmd")
    : join(root, "tools", "antigravity", "bin", "agy");
  mkdirSync(dirname(target), { recursive: true });
  if (isWindows) {
    process.env.FOUNDRY_NATIVE_CLI_INSTALL_COMMAND = `Set-Content -Path '${target.replaceAll("'", "''")}' -Value "@echo off\`r\`necho antigravity 1.2.3"`;
  } else {
    if (process.platform === "linux") {
      writeFileSync(
        join(root, "bin", "dbus-send"),
        `#!/bin/sh\necho '   object path "/org/freedesktop/secrets/collection/login"'\necho '   variant       boolean false'\n`,
        { mode: 0o755 },
      );
    }
    const installer = join(root, "install-agy.cjs");
    writeFileSync(
      installer,
      `require('node:fs').writeFileSync(${JSON.stringify(target)}, '#!/bin/sh\\necho antigravity 1.2.3\\n', { mode: 0o755 });\n`,
    );
    process.env.FOUNDRY_NATIVE_CLI_INSTALL_COMMAND = `'${process.execPath}' '${installer}'`;
  }
  clearNativeCliCache();
  const result = await installNativeCli("antigravity");
  assert.equal(result.ok, true, result.log);
  assert.equal(result.cli.installed, true);
  assert.equal(result.cli.version, "1.2.3");
});
