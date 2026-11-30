import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearNativeCliCache,
  claudeCommandCandidates,
  codexCommandCandidates,
  nativeCli,
  resolveClaudeCommand,
  resolveCodexCommand,
  resolveDeviceCommand,
} from "../dist/harness/native/native-cli.js";
import {
  nativeCliInvocation,
  windowsClaudeBash,
} from "../dist/harness/native/native-invocation.js";
import {
  clearNativeLoginHealth,
  readNativeLoginHealth,
} from "../dist/harness/native/native-login.js";
import { loadClaudeSdk } from "../dist/harness/agent-runtime/claude-sdk.js";
import { CodexAppServer } from "../dist/harness/agent-runtime/codex-client.js";
import { listCodexLocalModels } from "../dist/harness/models.js";
import { sandboxAvailable, sandboxLaunch } from "../dist/sandbox/index.js";

const windows = process.platform === "win32";
const fixture = fileURLToPath(
  new URL("./fixtures/windows-native-cli.cjs", import.meta.url),
);

test("Windows CLI candidates use PATH, known per-user locations, and explicit pins", () => {
  const home = "C:\\Users\\Ada";
  const env = { appdata: "D:\\Roaming", LocalAppData: "D:\\Local" };
  assert.ok(
    claudeCommandCandidates(env, home, "win32").includes(
      "D:\\Local\\Microsoft\\WinGet\\Links\\claude.exe",
    ),
  );
  assert.ok(
    claudeCommandCandidates(env, home, "win32").includes(
      "C:\\Users\\Ada\\.local\\bin\\claude.exe",
    ),
  );
  assert.ok(
    codexCommandCandidates(env, home, "win32").includes(
      "D:\\Roaming\\npm\\codex.cmd",
    ),
  );
  assert.deepEqual(
    codexCommandCandidates(
      { CODEX_CLI_PATH: "D:\\Tools\\codex.exe" },
      home,
      "win32",
    ),
    ["D:\\Tools\\codex.exe"],
  );
});

test("Windows launches native binaries directly and npm entry points without cmd.exe", () => {
  const bin = "D:\\Program Files\\Tools";
  const env = { Path: bin, PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" };
  const claude = bin + "\\claude.exe";
  const codexShim = bin + "\\codex.cmd";
  const codexEntry = bin + "\\node_modules\\@openai\\codex\\bin\\codex.js";
  const files = new Set([claude, codexShim, codexEntry]);
  const args = ["--config", "first line\nsecond line"];
  const invocation = (name, argv = args) =>
    nativeCliInvocation(name, argv, env, "win32", (path) => files.has(path));
  assert.deepEqual(invocation("claude"), { command: claude, args, env });
  assert.deepEqual(invocation("codex"), {
    command: process.execPath,
    args: [codexEntry, ...args],
    env,
  });
  files.delete(codexEntry);
  const shim = invocation("codex", ["app-server", 'x" & %PATH% !']);
  assert.equal(shim.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(shim.windowsVerbatimArguments, true);
  assert.equal(env.FOUNDRY_SHIM_LINE, undefined);
  assert.throws(() => invocation("codex"), /single-line/);
});

test("Claude Bash readiness identifies Git for Windows and explains missing or bad overrides", () => {
  const git = "D:\\Tools\\Git\\cmd\\git.exe";
  const bash = "D:\\Tools\\Git\\bin\\bash.exe";
  const files = new Set([git, bash]);
  const env = { Path: "D:\\Tools\\Git\\cmd" };
  const detect = (more = {}) =>
    windowsClaudeBash({ ...env, ...more }, (path) => files.has(path));
  assert.deepEqual(detect(), { path: bash });
  assert.deepEqual(detect({ claude_code_git_bash_path: bash }), { path: bash });
  assert.match(
    detect({ CLAUDE_CODE_GIT_BASH_PATH: "D:\\bad.exe" }).note,
    /existing Git for Windows bash.exe/,
  );
  assert.match(
    windowsClaudeBash({}, () => false).note,
    /winget install Git.Git/,
  );
});

test("Windows does not advertise any Foundry sandbox capabilities", () => {
  for (const kind of [
    "readonly_agent",
    "writable_tree",
    "offline_command",
    "loopback_service",
  ])
    assert.equal(sandboxAvailable(kind, "win32"), false);
  if (windows)
    assert.throws(
      () => sandboxLaunch({ kind: "readonly_agent" }, "fixture", []),
      {
        code: "unsupported_platform",
        message: /requires Foundry isolation.*unavailable on Windows/,
      },
    );
});

function fixtureDirectory(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "Foundry Native CLI ")));
  const cwd = join(root, "working directory");
  mkdirSync(cwd);
  const launchEnv = {
    FOUNDRY_NATIVE_TEST_NODE: process.execPath,
    FOUNDRY_NATIVE_TEST_SCRIPT: fixture,
    PATH: `${root};${process.env.PATH}`,
    PATHEXT: ".EXE;.CMD",
  };
  const previous = Object.fromEntries(
    Object.keys(launchEnv).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, launchEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    clearNativeLoginHealth();
    clearNativeCliCache();
    rmSync(root, { recursive: true, force: true });
  });
  for (const runtime of ["claude", "codex"])
    writeFileSync(
      join(root, runtime + ".cmd"),
      [
        "@echo off",
        `"%FOUNDRY_NATIVE_TEST_NODE%" "%FOUNDRY_NATIVE_TEST_SCRIPT%" ${runtime} %*`,
        "",
      ].join("\r\n"),
    );
  return { root, cwd, env: { ...process.env } };
}

const argv = [
  "",
  "two words",
  'quote" & more',
  "%PATH%",
  "!keep!",
  "D:\\path\\",
];

test(
  "Windows discovers and probes native executables and CLI shims on PATH",
  { skip: !windows },
  (t) => {
    const { root, cwd, env } = fixtureDirectory(t);
    copyFileSync(process.execPath, join(root, "native-probe.exe"));
    assert.match(
      resolveDeviceCommand(["native-probe"]).versionOutput,
      /^v22\./,
    );
    for (const [runtime, resolveCommand, version] of [
      ["claude", resolveClaudeCommand, "2.1.332"],
      ["codex", resolveCodexCommand, "0.172.0"],
    ]) {
      const command = resolveCommand();
      assert.equal(command, join(root, runtime + ".cmd"));
      assert.equal(nativeCli(runtime).version, version);
      assert.equal(readNativeLoginHealth(runtime).status, "healthy");
      const invocation = nativeCliInvocation(command, ["argv", ...argv], env);
      const result = spawnSync(invocation.command, invocation.args, {
        env: invocation.env,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        encoding: "utf8",
        cwd,
        timeout: 10000,
      });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      assert.deepEqual(JSON.parse(result.stdout), { args: argv, cwd });
    }
  },
);

test(
  "Windows Codex reads native model metadata through a shim",
  { skip: !windows },
  async (t) => {
    fixtureDirectory(t);
    assert.deepEqual(await listCodexLocalModels(), [
      { id: "fixture", label: "Fixture" },
    ]);
  },
);

test(
  "Windows Codex app-server completes JSON-RPC initialization over a shim",
  { skip: !windows, timeout: 25000 },
  async (t) => {
    const { cwd, env } = fixtureDirectory(t);
    const client = new CodexAppServer(
      resolveCodexCommand(),
      env,
      cwd,
      { initializeMs: 12000, controlMs: 5000 },
      argv,
    );
    try {
      assert.deepEqual(await client.request("fixture/argv", {}), {
        args: ["app-server", "--listen", "stdio://", ...argv],
        cwd,
      });
    } finally {
      await client.close();
    }
  },
);

test(
  "Windows Claude Agent SDK initializes its native stream through a shim",
  { skip: !windows, timeout: 25000 },
  async (t) => {
    const { cwd, env } = fixtureDirectory(t);
    const sdk = await loadClaudeSdk();
    const abortController = new AbortController();
    const query = sdk.query({
      prompt: (async function* () {
        await new Promise((resolve) =>
          abortController.signal.addEventListener("abort", resolve, {
            once: true,
          }),
        );
      })(),
      options: {
        abortController,
        cwd,
        env,
        pathToClaudeCodeExecutable: resolveClaudeCommand(),
        settingSources: [],
        tools: [],
        persistSession: false,
      },
    });
    const timer = setTimeout(() => abortController.abort(), 12000);
    try {
      assert.deepEqual(await query.supportedModels(), [
        { value: "fixture", displayName: "Fixture", description: cwd },
      ]);
    } finally {
      clearTimeout(timer);
      abortController.abort();
      await query.dispose();
    }
  },
);
