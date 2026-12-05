import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  currentPlatformHost,
  getPlatformHost,
} from "../dist/platform/host/index.js";
import { getPlatformKeyring } from "../dist/platform/keyring/index.js";
import {
  antigravityCommandCandidates,
  antigravityInvocation,
} from "../dist/harness/native/antigravity.js";
import { nativeCliInvocation } from "../dist/harness/native/native-invocation.js";
import { linkCodexSkills } from "../dist/skills/codex-native-skills.js";

test("PlatformHost exposes consistent orthogonal capabilities across darwin, linux, and win32", () => {
  const darwin = getPlatformHost("darwin");
  const linux = getPlatformHost("linux");
  const win32 = getPlatformHost("win32");

  assert.equal(darwin.capabilities.hasNativeSandbox, true);
  assert.equal(darwin.capabilities.dirLinkKind, "dir");
  assert.equal(darwin.capabilities.ipcKind, "unix");
  assert.equal(darwin.capabilities.caseInsensitiveEnv, false);

  assert.equal(linux.capabilities.hasNativeSandbox, true);
  assert.equal(linux.capabilities.caseInsensitivePaths, false);
  assert.equal(linux.capabilities.dirLinkKind, "dir");

  assert.equal(win32.capabilities.hasNativeSandbox, false);
  assert.equal(win32.capabilities.supportsManagedCliInstall, true);
  assert.equal(win32.capabilities.supportsManagedSkillTools, false);
  assert.equal(win32.capabilities.caseInsensitiveEnv, true);
  assert.equal(win32.capabilities.dirLinkKind, "junction");
  assert.equal(win32.capabilities.ipcKind, "named_pipe");
  assert.equal(win32.capabilities.hidesChildWindow, true);
  assert.equal(win32.capabilities.pathDelimiter, ";");

  assert.equal(
    win32.getEnv(
      { LocalAppData: "C:\\Users\\Alice\\AppData\\Local" },
      "LOCALAPPDATA",
    ),
    "C:\\Users\\Alice\\AppData\\Local",
  );
  assert.equal(
    win32.userHome({ UserProfile: "C:\\Users\\Alice" }),
    "C:\\Users\\Alice",
  );
  assert.equal(
    win32.sameLinkTarget("\\\\?\\C:\\Work\\Skills", "c:\\work\\skills"),
    true,
  );
});

test("PlatformKeyring stays passive on Windows and exposes read-only sandbox paths on macOS", (t) => {
  const winKeyring = getPlatformKeyring("win32");
  assert.equal(winKeyring.inspect(), undefined);
  assert.deepEqual(winKeyring.prepareSandboxAccess("/tmp/sb", "/tmp/home"), {
    env: {},
    protectedReadRoots: [],
    connectSockets: [],
  });

  const root = mkdtempSync(join(tmpdir(), "fdy-keyring-darwin-"));
  t.after(() => currentPlatformHost.removeTree(root));
  const realHome = join(root, "real");
  const sandboxHome = join(root, "sandbox");
  mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
  mkdirSync(join(realHome, "Library", "Preferences"), { recursive: true });
  writeFileSync(
    join(realHome, "Library", "Preferences", "com.apple.security.plist"),
    "plist",
  );
  mkdirSync(sandboxHome, { recursive: true });

  const darwinAccess = getPlatformKeyring("darwin").prepareSandboxAccess(
    sandboxHome,
    realHome,
  );
  assert.equal(darwinAccess.protectedReadRoots.length, 2);
  assert.equal(existsSync(join(sandboxHome, "Library", "Keychains")), true);
});

test("Antigravity Windows discovery and Native-First invocation preserve USERPROFILE and use --gemini-dir", () => {
  const candidates = antigravityCommandCandidates(
    { LocalAppData: "C:\\Users\\Alice\\AppData\\Local" },
    "win32",
  );
  assert.ok(
    candidates.some((entry) =>
      entry.toLowerCase().endsWith("\\agy\\bin\\agy.exe"),
    ),
    `expected LOCALAPPDATA agy.exe candidate, got ${JSON.stringify(candidates)}`,
  );
  assert.ok(candidates.includes("agy"));

  const invocation = antigravityInvocation("antigravity_local", {
    platform: "win32",
    baseEnv: {
      USERPROFILE: "C:\\Users\\Alice",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
      GEMINI_API_KEY: "should-strip",
    },
  });
  assert.equal(invocation.env.USERPROFILE, "C:\\Users\\Alice");
  assert.equal(invocation.env.APPDATA, "C:\\Users\\Alice\\AppData\\Roaming");
  assert.equal(invocation.env.HOME, undefined);
  assert.equal(invocation.env.GEMINI_API_KEY, undefined);
  assert.ok(invocation.args.includes("--gemini-dir"));
  assert.ok(invocation.args.includes("--app-data-dir"));
});

test("linkCodexSkills links workspace skills via PlatformHost without elevated symlink privileges", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fdy-codex-skills-"));
  t.after(() => currentPlatformHost.removeTree(root));
  const workspace = join(root, "workspace");
  const skillDir = join(root, "snapshot", "demo-skill");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "# demo\n");

  linkCodexSkills(
    {
      pluginDir: join(root, "snapshot"),
      skills: [
        {
          name: "demo-skill",
          dir: skillDir,
          source: "workspace",
        },
      ],
    },
    workspace,
  );

  const linkedSkill = join(
    workspace,
    ".agents",
    "skills",
    "demo-skill",
    "SKILL.md",
  );
  assert.equal(readFileSync(linkedSkill, "utf8"), "# demo\n");
});

test("Windows nativeCliInvocation resolves local --prefix .bin shims directly without cmd.exe", () => {
  const cliRoot =
    "C:\\Users\\Alice\\.foundry-tools\\agent-runtimes\\codex\\1.1.0\\cli";
  const codexShim = `${cliRoot}\\node_modules\\.bin\\codex.cmd`;
  const codexEntry = `${cliRoot}\\node_modules\\@openai\\codex\\bin\\codex.js`;
  const claudeRoot =
    "C:\\Users\\Alice\\.foundry-tools\\agent-runtimes\\claude\\2.1.300\\cli";
  const claudeShim = `${claudeRoot}\\node_modules\\.bin\\claude.cmd`;
  const claudeExe = `${claudeRoot}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
  const files = new Set([codexShim, codexEntry, claudeShim, claudeExe]);
  const isFile = (p) => files.has(p);

  const codex = nativeCliInvocation(
    codexShim,
    ["--version"],
    {},
    "win32",
    isFile,
  );
  assert.equal(codex.command, process.execPath);
  assert.deepEqual(codex.args, [codexEntry, "--version"]);

  const claude = nativeCliInvocation(
    claudeShim,
    ["--version"],
    {},
    "win32",
    isFile,
  );
  assert.equal(claude.command, claudeExe);
  assert.deepEqual(claude.args, ["--version"]);
});
