import "./fixtures/native-test-homes.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeLaunchPlan,
  codexFoundryTools,
  foundryClaudeSettings,
  resolvedClaudeCredential,
  codexSessionSecretsConfig,
  personalAgentInstructionFileSettings,
} from "../dist/session/session-launch-options.js";
import { claudeRootBypassRefusal } from "../dist/session/runner/claude-options.js";
import { codexRoleOptions } from "../dist/session/session-roles.js";

const session = { id: "sess_1", prompt: "hello", workspaceId: "ws_1" };

// Managed plans resolve real workspace paths for project instructions.
const workspaceRoot = mkdtempSync(join(tmpdir(), "session-launch-options-ws-"));
const workspacePath = join(workspaceRoot, "workspace");
mkdirSync(workspacePath, { recursive: true });
test.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));

const compatibleProfile = (overrides = {}) => ({
  id: "claude_local",
  runtime: "claude",
  label: "team-relay",
  origin: "server",
  connectionType: "anthropic_compatible",
  baseUrl: "https://relay.example.invalid",
  model: "model_hub/example",
  ...overrides,
});

// A channel's session follows only its own AGENTS.md, not the assistant
// home's above it; a home session keeps what it loads today (DEV-251).
test("only a channel's Claude run loads CLAUDE.md alone", () => {
  const channel = { id: "s", role: "personal_agent", workspaceAccess: "read" };
  assert.deepEqual(personalAgentInstructionFileSettings(channel), {
    pluginConfigs: {
      "cc-plugin-agents-md@builtin": {
        options: { instructionFiles: "claude-md" },
      },
    },
  });
  const item = { ...session, ...channel, assistantConversation: "item" };
  const plan = buildClaudeLaunchPlan({
    workspacePath,
    session: item,
    profile: compatibleProfile(),
  });
  assert.deepEqual(plan.settings.pluginConfigs, {
    "cc-plugin-agents-md@builtin": {
      options: { instructionFiles: "claude-md-and-agents-md" },
    },
  });
  assert.equal(plan.sdk.systemPrompt, undefined);

  for (const session of [
    { id: "s", role: "personal_agent" },
    { id: "s", role: "personal_agent", workspaceAccess: "write" },
    { id: "s", workspaceAccess: "read" },
  ]) {
    assert.deepEqual(personalAgentInstructionFileSettings(session), {});
  }
});

// Codex reads from a project root down; the channel folder has none above
// it, so the home's AGENTS.md never comes with the channel's (DEV-251).
test("a channel's Codex thread has no project root above it", () => {
  assert.equal(
    codexRoleOptions({ id: "s", role: "personal_agent" }),
    undefined,
  );
  const channel = codexRoleOptions({
    id: "s",
    role: "personal_agent",
    workspaceAccess: "read",
  });
  assert.deepEqual(channel.config.project_root_markers, [
    ".foundry-channel-root",
  ]);
  assert.equal(channel.thread.sandboxMode, "danger-full-access");

  const item = codexRoleOptions({
    id: "s",
    role: "personal_agent",
    workspaceAccess: "read",
    assistantConversation: "item",
  });
  assert.equal(item.config.project_root_markers, undefined);
  assert.equal(item.thread.sandboxMode, "danger-full-access");
});

test("Foundry flag settings pin auto-compaction on regardless of local user config", () => {
  const settings = foundryClaudeSettings(compatibleProfile(), session);
  assert.equal(settings.autoCompactEnabled, true);
  assert.equal(
    settings.env.ANTHROPIC_BASE_URL,
    "https://relay.example.invalid",
  );
  assert.equal(settings.env.ANTHROPIC_MODEL, "model_hub/example");
});

test("Claude Code keeps its own skills, managed or not", () => {
  const managed = {
    pluginDir: "/managed/set-a",
    skills: [{ name: "qa", dir: "/managed/set-a/skills/qa" }],
  };
  assert.equal(
    "disableBundledSkills" in
      foundryClaudeSettings(compatibleProfile(), session, managed),
    false,
  );
  assert.equal(
    "disableBundledSkills" in
      foundryClaudeSettings(compatibleProfile(), session),
    false,
  );
});

test("custom connection without a credential gets an actionable warning; a keyed one does not", () => {
  const keyed = buildClaudeLaunchPlan({
    workspacePath: "/tmp",
    session,
    profile: compatibleProfile({ apiKey: "fixture-key" }),
  });
  assert.deepEqual(keyed.warnings, []);
  assert.equal(resolvedClaudeCredential(keyed.env), "fixture-key");

  const keyless = buildClaudeLaunchPlan({
    workspacePath: "/tmp",
    session,
    profile: compatibleProfile(),
  });
  assert.equal(keyless.warnings.length, 1);
  assert.match(keyless.warnings[0], /resolved no credential/);
  assert.match(keyless.warnings[0], /401/);

  const official = buildClaudeLaunchPlan({
    workspacePath: "/tmp",
    session,
    profile: {
      id: "claude_native",
      runtime: "claude",
      label: "claude login",
      connectionType: "local_login",
    },
  });
  assert.deepEqual(official.warnings, []);
});

test("the SDK launch plan passes the workspace plugin and its skill allowlist to Claude Code", () => {
  const managed = {
    pluginDir: "/managed/set-a",
    skills: [{ name: "qa", dir: "/managed/set-a/skills/qa" }],
  };
  const plan = buildClaudeLaunchPlan({
    workspacePath,
    session: { ...session, prompt: "/qa run checks" },
    profile: compatibleProfile({ apiKey: "fixture-key" }),
    managedSkills: managed,
  });
  assert.equal(plan.prompt, "/foundry-workspace:qa run checks");
  // Native settings still load, with the model's skill listing limited by the SDK.
  assert.equal(plan.sdk.settingSources, undefined);
  assert.equal(plan.sdk.strictMcpConfig, undefined);
  assert.deepEqual(plan.sdk.skills, ["foundry-workspace:qa"]);
  assert.equal(plan.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, "1");
  // How to use Foundry comes from its MCP server's instructions and the
  // device's resources from list_resources: nothing is appended.
  assert.equal(plan.sdk.systemPrompt, undefined);
  assert.deepEqual(plan.sdk.plugins, [
    { type: "local", path: "/managed/set-a" },
  ]);
  assert.equal(plan.settings.disableBundledSkills, undefined);
  assert.equal(plan.settings.autoCompactEnabled, true);
  // Any skill or command the agent knows may be invoked.
  plan.validatePrompt("/simplify the diff");
  plan.validatePrompt("/my-local-skill go");
});

test("the person's own commands and custom profile commands are not refused", () => {
  const managed = {
    pluginDir: "/managed/set-a",
    skills: [{ name: "qa", dir: "/managed/set-a/skills/qa" }],
  };
  assert.doesNotThrow(() =>
    buildClaudeLaunchPlan({
      workspacePath,
      session: { ...session, prompt: "/team-domain-mapping now" },
      profile: compatibleProfile({ apiKey: "k" }),
      managedSkills: managed,
    }),
  );
  assert.doesNotThrow(() =>
    buildClaudeLaunchPlan({
      workspacePath,
      session: { ...session, prompt: "/qa now" },
      profile: compatibleProfile({ apiKey: "k", command: "custom-cli" }),
      managedSkills: managed,
    }),
  );
});

test("the launch plan keeps the native session and its imported turns", () => {
  const plan = buildClaudeLaunchPlan({
    workspacePath,
    session: {
      ...session,
      nativeSessionId: "native-kept",
      input: {
        id: "in",
        prompt: "continue",
        importedContext: "User: missed turn",
      },
    },
    profile: compatibleProfile({ apiKey: "k" }),
    managedSkills: {
      pluginDir: "/managed/set-b",
      skills: [{ name: "qa", dir: "/managed/set-b/skills/qa" }],
    },
  });
  assert.equal("session" in plan, false);
  assert.match(plan.prompt, /User: missed turn/);
  assert.match(plan.prompt, /continue$/);
});

test("sessions with an orchestration identity get the Foundry tools with their own token", async () => {
  const { registerSessionAmbientEnv } =
    await import("../dist/session/session-ambient.js");
  const ambient = {
    serverURL: "http://127.0.0.1:31982",
    sessionToken: "token-for-sess_tools",
    workspaceID: "ws_1",
  };
  const unregister = registerSessionAmbientEnv("sess_tools", ambient);
  try {
    const chat = { ...session, id: "sess_tools", source: "chat" };
    const plan = buildClaudeLaunchPlan({
      workspacePath: "/tmp",
      session: chat,
      profile: compatibleProfile({ apiKey: "k" }),
    });
    assert.deepEqual(plan.mcpServers, {
      foundry: {
        type: "http",
        url: "http://127.0.0.1:31982/api/mcp",
        headers: { Authorization: "Bearer token-for-sess_tools" },
        // Outlasts the server's 10-minute cap on a waiting call.
        timeout: 660000,
      },
    });
    assert.deepEqual(
      plan.sdk.mcpServers,
      {},
      "native MCP is disabled; session MCP is attached after launch",
    );
    assert.deepEqual(plan.sdk.allowedTools, ["mcp__foundry"]);
    assert.equal(
      plan.env.FOUNDRY_SESSION_TOKEN,
      undefined,
      "the commands Claude runs never inherit the token",
    );
    assert.equal(plan.env.FOUNDRY_SERVER_URL, "http://127.0.0.1:31982");
    assert.equal(
      JSON.stringify(plan.env).includes("token-for-sess_tools"),
      false,
    );
    const naming = buildClaudeLaunchPlan({
      workspacePath: "/tmp",
      session: { ...chat, source: "naming" },
      profile: compatibleProfile({ apiKey: "k" }),
    });
    assert.equal(naming.mcpServers, undefined, "utility sessions get no tools");
    assert.equal(naming.sdk.allowedTools, undefined);
  } finally {
    unregister();
  }
  const anonymous = buildClaudeLaunchPlan({
    workspacePath: "/tmp",
    session: { ...session, id: "sess_without_token" },
    profile: compatibleProfile({ apiKey: "k" }),
  });
  assert.equal(anonymous.mcpServers, undefined, "no token, no tools");
});

test("Codex sessions get the same pre-approved Foundry tools, token read from their env", async () => {
  const { registerSessionAmbientEnv } =
    await import("../dist/session/session-ambient.js");
  const unregister = registerSessionAmbientEnv("sess_codex_tools", {
    serverURL: "http://127.0.0.1:31982",
    sessionToken: "token-for-sess_codex_tools",
    workspaceID: "ws_1",
  });
  try {
    const tools = codexFoundryTools({
      ...session,
      id: "sess_codex_tools",
      source: "chat",
    });
    const server = {
      url: "http://127.0.0.1:31982/api/mcp",
      bearer_token_env_var: "FOUNDRY_SESSION_TOKEN",
      default_tools_approval_mode: "approve",
      // Outlasts the server's 10-minute cap on a waiting call.
      tool_timeout_sec: 660,
    };
    assert.deepEqual(tools.config, { mcp_servers: { foundry: server } });
    assert.equal(
      JSON.stringify(tools.config).includes("token-for-sess_codex_tools"),
      false,
      "the token stays in the environment, never in config or argv",
    );
    assert.deepEqual(
      codexSessionSecretsConfig(),
      {
        shell_environment_policy: { exclude: ["FOUNDRY_SESSION_TOKEN"] },
        allow_login_shell: false,
        features: { shell_snapshot: false },
      },
      "Codex keeps the token out of the commands it runs, and runs them without a login shell that would reset the tool folder on PATH",
    );
    assert.equal(
      codexFoundryTools({
        ...session,
        id: "sess_codex_tools",
        source: "naming",
      }),
      undefined,
      "utility sessions get no tools",
    );
  } finally {
    unregister();
  }
  assert.equal(
    codexFoundryTools({ ...session, id: "sess_unknown" }),
    undefined,
  );
});

test("an Issue's clarification runs only the read tools its role allows", async () => {
  const { registerSessionAmbientEnv } =
    await import("../dist/session/session-ambient.js");
  const { claudePermissionMode } =
    await import("../dist/session/runner/claude-options.js");
  const { codexSandboxMode, codexApprovalPolicy, codexApprovalsReviewer } =
    await import("../dist/session/runner/codex-options.js");
  const clarification = {
    ...session,
    id: "sess_clarify",
    source: "issue",
    role: "issue_clarification",
    issueId: "iss_1",
  };
  const unregister = registerSessionAmbientEnv("sess_clarify", {
    serverURL: "http://127.0.0.1:31982",
    sessionToken: "token-for-sess_clarify",
    workspaceID: "ws_1",
  });
  try {
    // Whatever the profile asks for, the role decides.
    const profile = compatibleProfile({
      apiKey: "k",
      claudePermissionMode: "bypassPermissions",
      codexSandboxMode: "danger-full-access",
      codexApprovalPolicy: "on-request",
    });
    const plan = buildClaudeLaunchPlan({
      workspacePath,
      session: clarification,
      profile,
    });
    assert.equal(plan.sdk.permissionMode, "dontAsk");
    assert.deepEqual(plan.sdk.allowedTools, [
      "Read",
      "Grep",
      "Glob",
      "mcp__foundry__list_sessions",
      "mcp__foundry__read_context",
    ]);
    for (const tool of ["Bash", "Write", "Edit", "Task", "WebFetch"])
      assert.ok(plan.sdk.disallowedTools.includes(tool), tool);
    assert.deepEqual(plan.sdk.settingSources, []);
    assert.equal(plan.sdk.strictMcpConfig, true);
    assert.ok(plan.mcpServers.foundry, "the Foundry tools are still there");
    assert.equal(claudePermissionMode(clarification, profile), "dontAsk");
    assert.equal(codexSandboxMode(clarification, profile), "read-only");
    assert.equal(codexApprovalPolicy(clarification, profile), "never");
    const codex = codexFoundryTools(clarification);
    assert.deepEqual(codex.config.mcp_servers.foundry.enabled_tools, [
      "list_sessions",
      "read_context",
    ]);
    // A chat keeps the person's own choice.
    assert.equal(claudePermissionMode(session, profile), "bypassPermissions");
    assert.equal(codexApprovalPolicy(session, profile), "on-request");
    // Codex 0.167 refuses on-failure: a profile or session saved with it
    // runs as on-request.
    assert.equal(
      codexApprovalPolicy(
        session,
        compatibleProfile({ apiKey: "k", codexApprovalPolicy: "on-failure" }),
      ),
      "on-request",
    );
    assert.equal(
      codexApprovalPolicy(
        { ...session, codexApprovalPolicy: "on-failure" },
        profile,
      ),
      "on-request",
    );
    // Codex 0.180 reviews on-request by itself unless told who decides.
    const reviewer = (choice) =>
      codexApprovalsReviewer(
        { ...session, codexApprovalPolicy: choice },
        profile,
      );
    assert.equal(reviewer("on-request"), "user");
    assert.equal(reviewer("untrusted"), "user");
    assert.equal(reviewer("on-failure"), "user");
    assert.equal(reviewer("auto-review"), "auto_review");
    assert.equal(reviewer("never"), undefined);
    assert.equal(
      codexApprovalPolicy(
        { ...session, codexApprovalPolicy: "auto-review" },
        profile,
      ),
      "on-request",
    );
    assert.equal(codexApprovalsReviewer(clarification, profile), undefined);
  } finally {
    unregister();
  }
});

test("root with Bypass permissions is refused up front unless the process runs in a sandbox", () => {
  assert.match(
    claudeRootBypassRefusal("bypassPermissions", 0, {}),
    /runs as root/,
  );
  assert.equal(
    claudeRootBypassRefusal("bypassPermissions", 1000, {}),
    undefined,
  );
  assert.equal(claudeRootBypassRefusal("acceptEdits", 0, {}), undefined);
  assert.equal(
    claudeRootBypassRefusal("bypassPermissions", 0, { IS_SANDBOX: "1" }),
    undefined,
  );
  assert.equal(
    claudeRootBypassRefusal("bypassPermissions", 0, {
      CLAUDE_CODE_BUBBLEWRAP: "1",
    }),
    undefined,
  );
});
