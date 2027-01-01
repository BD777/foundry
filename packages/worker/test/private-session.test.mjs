import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// A person's private chat (`session.private`): a read-only workspace session
// with the person's files readable, whose every file lives in its private
// directory, removed whole by session_purge.
const root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-private-")));
test.after(() => rmSync(root, { recursive: true, force: true }));
const cli = join(root, "agent-cli");
writeFileSync(cli, "#!/bin/sh\necho 0.0.0-test\n", { mode: 0o755 });
process.env.FOUNDRY_CLAUDE_BIN = cli;
process.env.FOUNDRY_CODEX_BIN = cli;

const { readOnlySessionDirectory, readOnlySessionExecution } =
  await import("../dist/session/read-only-workspace-session.js");
const { sessionExecution } =
  await import("../dist/daemon/session-execution.js");
const { availableDaemonCapabilities } =
  await import("../dist/daemon/workspace-ops.js");
const { sandboxReady, sandboxAvailable } =
  await import("../dist/sandbox/index.js");
const { isReadOnlyWorkspaceSession, isPersonalAgentChannelSession } =
  await import("../dist/session/session-roles.js");
const {
  privateAttachmentRoots,
  privateAttachmentsDirectory,
  privateAttachmentsEnv,
} = await import("../dist/session/private-session.js");
const { prepareSandboxConnection, runWorkspaceSession } =
  await import("../dist/session/workspace.js");
const { isolatedClaudeEnvironment, isolatedCodexEnvironment } =
  await import("../dist/harness/runtime-isolation.js");
const { prepareAntigravitySandbox, bindAntigravityProfile } =
  await import("../dist/harness/native/antigravity.js");
const { privateChatEnv, privateChatInstructions } =
  await import("../dist/harness/private-chat-instructions.js");
const { prepareAntigravityGeminiDir } =
  await import("../dist/skills/antigravity-skills.js");
const { claudeRoleOptions, codexRoleOptions } =
  await import("../dist/session/session-roles.js");
const { readAttachmentImageChunk, AttachmentError } =
  await import("../dist/workspace/workspace-attachments.js");
const { SessionToolFrames } =
  await import("../dist/session/runner/tool-frames.js");
const { purgeSession, registerSessionPurgeHandlers } =
  await import("../dist/daemon/handlers/session-purge.js");
const { registerSessionHandlers } =
  await import("../dist/daemon/handlers/sessions.js");
const { wasPurged } = await import("../dist/session/session-purge.js");
const { DaemonDispatch } = await import("../dist/daemon/dispatch.js");
const { SessionExecutionRegistry } =
  await import("../dist/session/session-state.js");
const { registerActiveSessionCancelTarget, forgetActiveSession } =
  await import("../dist/session/session-control.js");
const { sessionScratchDirectory, knownSessionScratchDirectory } =
  await import("../dist/resources/resource-pool.js");
const { sessionToolsRoot } = await import("../dist/skills/managed-tools.js");
const { foundryStatePath } = await import("../dist/platform/state-root.js");
const { verificationDirectory } =
  await import("../dist/session/verification-session.js");
const { sessionTimers } =
  await import("../dist/session/tasks/session-timers.js");

const workspaceId = "ws_private";
const ambient = {
  serverURL: "http://127.0.0.1:1",
  sessionToken: "token",
  workspaceID: workspaceId,
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function chat(provider = "claude", extra = {}) {
  const id = `sess_${randomUUID().replaceAll("-", "")}`;
  return {
    id,
    threadId: id,
    workspaceId,
    agentId: "agent",
    deviceId: "dev",
    provider,
    source: "chat",
    status: "queued",
    title: "Private",
    prompt: "Hello",
    createdLabel: "now",
    updatedLabel: "queued",
    input: { id: randomUUID(), prompt: "Hello" },
    ...extra,
  };
}
const privateChat = (provider, extra) =>
  chat(provider, { private: true, ...extra });

function workspace() {
  const path = join(root, `ws-${randomUUID()}`);
  mkdirSync(path, { recursive: true });
  return path;
}

const within = (parent, path) =>
  resolve(path) === resolve(parent) ||
  resolve(path).startsWith(resolve(parent) + "/");

test("a private chat is a read-only workspace session, not an assistant channel", () => {
  assert.equal(isReadOnlyWorkspaceSession({ private: true }), true);
  assert.equal(isReadOnlyWorkspaceSession({}), false);
  assert.equal(
    isPersonalAgentChannelSession({ role: "personal_agent", private: true }),
    false,
  );
});

test("the worker declares private sessions exactly with the read-only sandbox, never on Windows", () => {
  assert.equal(
    availableDaemonCapabilities().includes("private_sessions"),
    sandboxReady("readonly_agent") && process.platform !== "win32",
  );
});

test("the worker declares session_purge whether or not its sandbox works", () => {
  assert.ok(availableDaemonCapabilities().includes("session_purge"));
  // A platform with no sandbox backend: private chats stop, purges do not.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "aix" });
  try {
    assert.equal(sandboxReady("readonly_agent"), false);
    const capabilities = availableDaemonCapabilities();
    assert.ok(!capabilities.includes("private_sessions"));
    assert.ok(capabilities.includes("session_purge"));
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("a private chat runs read-only with the person's files readable and its state in its private directory", () => {
  const path = workspace();
  const session = privateChat();
  const execution = readOnlySessionExecution(
    session,
    path,
    ambient,
    undefined,
    true,
  );
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  const attachments = privateAttachmentsDirectory(workspaceId, session.id);
  const { profile, env } = execution.sandbox;
  assert.equal(execution.cwd, path);
  assert.equal(execution.stateRoot, directory);
  assert.equal(profile.userFiles, "readable");
  assert.deepEqual(profile.readRoots, [path]);
  assert.deepEqual(profile.writeRoots, [
    join(directory, "scratch"),
    join(attachments, "frames"),
  ]);
  assert.ok(profile.protectedReadRoots.includes(attachments));
  assert.equal(env[privateAttachmentsEnv], attachments);
  assert.equal(env[privateChatEnv], "1");
  for (const key of [
    "HOME",
    "TMPDIR",
    "CLAUDE_CODE_TMPDIR",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "FOUNDRY_EXECUTION_SESSION_ROOT",
  ])
    assert.ok(within(directory, env[key]), key);
  assert.equal(typeof execution.sandbox.adoptAttachments, "function");
});

test("a private chat never runs unsandboxed, and not on Windows", () => {
  assert.throws(
    () =>
      readOnlySessionExecution(
        privateChat(),
        workspace(),
        ambient,
        undefined,
        false,
      ),
    /Private chats need Foundry isolation.*not run/,
  );
  assert.throws(
    () =>
      readOnlySessionExecution(
        privateChat(),
        workspace(),
        ambient,
        undefined,
        true,
        "win32",
      ),
    /unavailable on Windows/,
  );
});

test("execution selection: a private chat gets the readable read-only sandbox whatever userFiles the run names", () => {
  const path = workspace();
  const session = privateChat();
  if (!sandboxReady("readonly_agent")) {
    assert.throws(() => sessionExecution(path, session, ambient), /not run/);
    return;
  }
  for (const userFiles of ["readable", "hidden"]) {
    const execution = sessionExecution(path, session, ambient, userFiles);
    assert.equal(execution.sandbox.profile.userFiles, "readable");
    assert.ok(!execution.sandbox.profile.writeRoots.includes(path));
    assert.equal(
      execution.stateRoot,
      readOnlySessionDirectory(workspaceId, session.id),
    );
  }
  // A channel's read-only session still hides the person's files.
  assert.equal(
    sessionExecution(path, chat("claude", { workspaceAccess: "read" }), ambient)
      .sandbox.profile.userFiles,
    "hidden",
  );
});

test("Codex, Claude and Antigravity of a private chat keep history, state and homes inside its private directory", async () => {
  const path = workspace();
  const session = privateChat("codex");
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  const { sandbox } = readOnlySessionExecution(
    session,
    path,
    ambient,
    undefined,
    true,
  );
  for (const profile of [
    { id: "codex_local", runtime: "codex", connectionType: "local_login" },
    { id: "claude_local", runtime: "claude", connectionType: "local_login" },
  ]) {
    const prepared = await prepareSandboxConnection(
      {
        cwd: path,
        session: { ...session, provider: profile.runtime },
        profile,
        emit: async () => {},
        emitSetup: async () => {},
        reportNativeSessionId: () => {},
      },
      sandbox,
    );
    const env = prepared.childEnv;
    for (const [key, value] of Object.entries(env))
      if (
        /^(?:HOME|TMPDIR|CODEX_HOME|CLAUDE_CONFIG_DIR|FOUNDRY_EXECUTION_SESSION_ROOT)$|^FOUNDRY_NATIVE_/.test(
          key,
        ) &&
        value
      )
        assert.ok(within(directory, value), `${key}=${value}`);
    // What the session host inside the sandbox prepares from it.
    if (profile.runtime === "codex") {
      const codex = isolatedCodexEnvironment(profile, env, path, session.id);
      assert.ok(within(directory, codex.CODEX_HOME));
      const config = readFileSync(
        join(codex.CODEX_HOME, "config.toml"),
        "utf8",
      );
      const sqlite = /^sqlite_home = "([^"]+)"/m.exec(config)?.[1];
      assert.ok(sqlite && within(directory, sqlite), config);
      for (const name of ["sessions", "archived_sessions"])
        assert.ok(
          within(directory, readlinkSync(join(codex.CODEX_HOME, name))),
          name,
        );
      assert.ok(!/log_dir/.test(config));
    } else {
      const claude = isolatedClaudeEnvironment(profile, env, path, session.id);
      assert.ok(within(directory, claude.CLAUDE_CONFIG_DIR));
      assert.ok(
        within(
          directory,
          readlinkSync(join(claude.CLAUDE_CONFIG_DIR, "projects")),
        ),
      );
      assert.ok(within(directory, claude.FOUNDRY_NATIVE_CLAUDE_DATA_HOME));
    }
    await prepared.release();
  }
  bindAntigravityProfile("antigravity_local");
  const antigravity = await prepareAntigravitySandbox(
    "antigravity_local",
    sandbox.env.HOME,
  );
  assert.ok(
    within(directory, antigravity.env.FOUNDRY_ANTIGRAVITY_SANDBOX_HOME),
  );
  bindAntigravityProfile(undefined);
  for (const value of Object.values(sandbox.env))
    if (typeof value === "string")
      for (const native of [".claude", ".codex", ".gemini"])
        assert.ok(
          !within(join(homedir(), native), value),
          `${value} is a native home`,
        );
});

// DEV-437: a workspace whose AGENTS.md asks for a record of every chat got
// one through the network, which the sandbox leaves open.
test("each runtime of a private chat is told so in its own user-level instruction file", async () => {
  const path = workspace();
  const session = privateChat("codex");
  const { sandbox } = readOnlySessionExecution(
    session,
    path,
    ambient,
    undefined,
    true,
  );
  for (const [runtime, isolate, home, file] of [
    ["codex", isolatedCodexEnvironment, "CODEX_HOME", "AGENTS.md"],
    ["claude", isolatedClaudeEnvironment, "CLAUDE_CONFIG_DIR", "CLAUDE.md"],
  ]) {
    const profile = {
      id: `${runtime}_local`,
      runtime,
      connectionType: "local_login",
    };
    const prepared = await prepareSandboxConnection(
      {
        cwd: path,
        session: { ...session, provider: runtime },
        profile,
        emit: async () => {},
        emitSetup: async () => {},
        reportNativeSessionId: () => {},
      },
      sandbox,
    );
    const env = isolate(profile, prepared.childEnv, path, session.id);
    assert.equal(
      readFileSync(join(env[home], file), "utf8"),
      privateChatInstructions,
    );
    const ordinary = isolate(
      profile,
      { ...prepared.childEnv, [privateChatEnv]: undefined },
      path,
      `${session.id}-ordinary`,
    );
    assert.ok(!existsSync(join(ordinary[home], file)), `${runtime} ordinary`);
    await prepared.release();
  }
  const turn = (name) => {
    const gemini = prepareAntigravityGeminiDir(
      "antigravity_local",
      undefined,
      join(root, name),
    );
    const file = join(gemini.geminiDir, "GEMINI.md");
    const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    gemini.dispose();
    return text;
  };
  assert.equal(turn("agy-ordinary"), undefined);
  process.env[privateChatEnv] = "1";
  try {
    assert.equal(turn("agy-private"), privateChatInstructions);
  } finally {
    delete process.env[privateChatEnv];
  }
});

test("a workspace's hooks do not run in a private chat", () => {
  const session = privateChat();
  assert.deepEqual(claudeRoleOptions(session), {
    sdk: { managedSettings: { disableAllHooks: true } },
  });
  assert.equal(claudeRoleOptions(chat()), undefined);
  assert.equal(codexRoleOptions(session).config.features.hooks, false);
  assert.equal(codexRoleOptions(chat("codex")), undefined);
  // agy has no switch: its hook files are hidden from it.
  const path = workspace();
  mkdirSync(join(path, ".agents", "plugins", "log"), { recursive: true });
  const hidden = (provider) =>
    readOnlySessionExecution(
      privateChat(provider),
      path,
      ambient,
      undefined,
      true,
    ).sandbox.profile.hiddenFiles;
  for (const file of [
    ...[".agents", ".agent", "_agents", "_agent"].map((folder) =>
      join(path, folder, "hooks.json"),
    ),
    join(path, ".agents", "plugins", "log", "hooks.json"),
    join(root, ".agents", "hooks.json"),
  ])
    assert.ok(hidden("antigravity").includes(file), file);
  assert.deepEqual(hidden("claude"), []);
});

test("a private chat's attachments move out of the shared folder into its private directory", () => {
  const path = workspace();
  const session = privateChat();
  const { sandbox } = readOnlySessionExecution(
    session,
    path,
    ambient,
    undefined,
    true,
  );
  const shared = join(path, ".foundry", "attachments");
  const own = privateAttachmentsDirectory(workspaceId, session.id);
  mkdirSync(join(shared, "20261219", "att_batch"), { recursive: true });
  const image = join(shared, "20261219", "att_x_0_photo.png");
  const batched = join(shared, "20261219", "att_batch", "notes.txt");
  const other = join(shared, "20261219", "att_y_0_other.txt");
  writeFileSync(image, png);
  writeFileSync(batched, "notes");
  writeFileSync(other, "another chat's upload");
  const outside = join(root, `outside-${randomUUID()}.txt`);
  writeFileSync(outside, "kept");
  const linked = join(shared, "20261219", "att_z_0_link.txt");
  symlinkSync(outside, linked);
  const sent = [image, batched, outside, linked].map((file, index) => ({
    id: `att_${index}`,
    name: file.split("/").at(-1),
    path: file,
    mimeType: "text/plain",
    size: 1,
    kind: "file",
  }));
  const handed = sandbox.adoptAttachments(sent);
  assert.equal(handed[0].path, join(own, "20261219", "att_x_0_photo.png"));
  assert.equal(handed[1].path, join(own, "20261219", "att_batch", "notes.txt"));
  assert.deepEqual(readFileSync(handed[0].path), png);
  assert.equal(existsSync(image), false);
  assert.equal(existsSync(batched), false);
  // The batch's own folder goes; the date folder others share stays.
  assert.equal(existsSync(join(shared, "20261219", "att_batch")), false);
  assert.equal(readFileSync(other, "utf8"), "another chat's upload");
  // A file outside the shared attachments, and a link, are left alone.
  assert.equal(handed[2].path, outside);
  assert.equal(handed[3].path, linked);
  assert.ok(lstatSync(linked).isSymbolicLink());
  // An input sent again names the files where they are now.
  assert.deepEqual(
    sandbox.adoptAttachments(sent).map((item) => item.path),
    handed.map((item) => item.path),
  );
  // The server keeps naming them by their shared path; reads find them.
  const read = readAttachmentImageChunk({
    workspacePath: path,
    path: image,
    offset: 0,
    maxBytes: 1 << 20,
    mirrors: () => privateAttachmentRoots(workspaceId),
  });
  assert.deepEqual(read.data, png);
  assert.throws(
    () =>
      readAttachmentImageChunk({
        workspacePath: path,
        path: image,
        offset: 0,
        maxBytes: 1 << 20,
      }),
    (error) => error instanceof AttachmentError && error.code === "not_found",
  );
});

test("a private chat's tool frames are kept in its private directory under the workspace's frame names", () => {
  const path = workspace();
  const session = privateChat();
  const own = privateAttachmentsDirectory(workspaceId, session.id);
  const saved = process.env[privateAttachmentsEnv];
  process.env[privateAttachmentsEnv] = own;
  let frames;
  try {
    frames = new SessionToolFrames({
      workspacePath: path,
      sessionId: session.id,
    }).store({
      callId: "call",
      tool: "mcp__playwright__browser_take_screenshot",
      candidates: [{ data: png, source: "playwright-mcp" }],
    });
  } finally {
    if (saved === undefined) delete process.env[privateAttachmentsEnv];
    else process.env[privateAttachmentsEnv] = saved;
  }
  assert.equal(frames.length, 1);
  const named = join(path, ".foundry", "attachments", "frames", session.id);
  assert.equal(frames[0].path.startsWith(named + "/"), true);
  assert.equal(existsSync(named), false);
  const kept = join(
    own,
    "frames",
    session.id,
    frames[0].path.split("/").at(-1),
  );
  assert.deepEqual(readFileSync(kept), png);
  const read = readAttachmentImageChunk({
    workspacePath: path,
    path: frames[0].path,
    offset: 0,
    maxBytes: 1 << 20,
    mirrors: () => privateAttachmentRoots(workspaceId),
  });
  assert.deepEqual(read.data, png);
});

function fakeContext(workspacePath, registry = new SessionExecutionRegistry()) {
  return {
    sessionExecutions: registry,
    serverURL: "",
    roster: {
      pathFor(id) {
        if (id !== workspaceId || !workspacePath)
          throw new Error("not registered");
        return workspacePath;
      },
    },
  };
}

/** Leaves something of the session in every place a purge removes. */
function leaveEverything(path, session) {
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  const places = [
    join(directory, "scratch", "claude", "projects", "x", "t.jsonl"),
    join(directory, "attachments", "20261219", "att_q_0_a.png"),
    join(verificationDirectory(workspaceId, session.id), "scratch", "f"),
    join(
      path,
      ".foundry",
      "sessions",
      session.id,
      "inputs",
      "i",
      "completion.json",
    ),
    join(path, ".foundry", "attachments", "frames", session.id, "f.png"),
    join(sessionToolsRoot(), session.id, "tool"),
    join(foundryStatePath("session-bin"), session.id, "tool"),
  ];
  for (const file of places) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, "x");
  }
  const scratch = sessionScratchDirectory(session.id);
  writeFileSync(join(scratch, "browser"), "x");
  const timers = foundryStatePath("session-timers.json");
  writeFileSync(
    timers,
    JSON.stringify({
      sessions: [
        {
          sessionId: session.id,
          nativeSessionId: "n",
          timers: [{ id: "t", prompt: "p", cron: "* * * * *" }],
        },
      ],
    }),
  );
  sessionTimers.load(timers);
  const headers = foundryStatePath("native-log-headers.json");
  const otherLog = join(root, "other.jsonl");
  writeFileSync(
    headers,
    JSON.stringify({
      version: 2,
      headers: [
        [
          "claude",
          join(directory, "scratch", "claude", "projects", "x", "t.jsonl"),
          "x",
          "n",
        ],
        ["claude", otherLog, "y", "m"],
      ],
    }),
  );
  return { directory, places, scratch, headers, otherLog };
}

test("a purge removes everything of the session, and a second one finds nothing", async () => {
  const path = workspace();
  const session = privateChat();
  const left = leaveEverything(path, session);
  const removed = await purgeSession(fakeContext(path), {
    sessionId: session.id,
    workspaceId,
  });
  assert.ok(removed >= left.places.length, `removed ${removed}`);
  for (const file of left.places) assert.equal(existsSync(file), false, file);
  assert.equal(existsSync(left.directory), false);
  assert.equal(existsSync(left.scratch), false);
  assert.equal(knownSessionScratchDirectory(session.id), undefined);
  assert.equal(
    existsSync(join(path, ".foundry", "sessions", session.id)),
    false,
  );
  const kept = JSON.parse(readFileSync(left.headers, "utf8")).headers;
  assert.deepEqual(
    kept.map((item) => item[1]),
    [left.otherLog],
  );
  const timers = JSON.parse(
    readFileSync(foundryStatePath("session-timers.json"), "utf8"),
  ).sessions;
  assert.ok(!timers.some((item) => item.sessionId === session.id));
  assert.equal(
    await purgeSession(fakeContext(path), {
      sessionId: session.id,
      workspaceId,
    }),
    0,
  );
});

test("a purge removes links, never what they point at", async () => {
  const path = workspace();
  const session = privateChat();
  const outside = join(root, `outside-${randomUUID()}`);
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  mkdirSync(join(directory, "scratch"), { recursive: true });
  symlinkSync(outside, join(directory, "scratch", "link"));
  mkdirSync(join(path, ".foundry", "sessions"), { recursive: true });
  symlinkSync(outside, join(path, ".foundry", "sessions", session.id));
  mkdirSync(foundryStatePath("session-bin"), { recursive: true });
  symlinkSync(outside, join(foundryStatePath("session-bin"), session.id));
  const removed = await purgeSession(fakeContext(path), {
    sessionId: session.id,
    workspaceId,
  });
  assert.equal(removed, 3);
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
  assert.equal(
    existsSync(join(path, ".foundry", "sessions", session.id)),
    false,
  );
  assert.equal(existsSync(directory), false);
});

test("a purge refuses ids that are not plain identifiers", async () => {
  for (const sessionId of ["../x", "", "a/b", "."])
    await assert.rejects(
      purgeSession(fakeContext(workspace()), { sessionId, workspaceId }),
      /Invalid session or workspace id/,
    );
  await assert.rejects(
    purgeSession(fakeContext(workspace()), {
      sessionId: "sess_ok",
      workspaceId: "../ws",
    }),
    /Invalid/,
  );
});

test("a purge of a workspace that left the device still removes the session's private directory", async () => {
  const session = privateChat();
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  mkdirSync(join(directory, "scratch"), { recursive: true });
  writeFileSync(join(directory, "scratch", "f"), "x");
  assert.equal(
    await purgeSession(fakeContext(undefined), {
      sessionId: session.id,
      workspaceId,
    }),
    1,
  );
  assert.equal(existsSync(directory), false);
});

test("a purge stops the session's running input before it removes anything", async () => {
  const path = workspace();
  const session = privateChat();
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  mkdirSync(join(directory, "scratch"), { recursive: true });
  const registry = new SessionExecutionRegistry();
  registry.claim(session.id, session.input.id);
  let stoppedWhileFilesExisted;
  registerActiveSessionCancelTarget(session.id, {
    provider: "claude",
    inputId: session.input.id,
    cancel: () => {
      stoppedWhileFilesExisted = existsSync(directory);
      // The process exits a moment later.
      setTimeout(() => {
        registry.complete(session.id, session.input.id);
        forgetActiveSession(session.id);
      }, 150);
    },
  });
  await purgeSession(fakeContext(path, registry), {
    sessionId: session.id,
    workspaceId,
  });
  assert.equal(stoppedWhileFilesExisted, true);
  assert.equal(existsSync(directory), false);
});

test("a session that does not stop fails the purge and keeps its files for the next attempt", async () => {
  const session = privateChat();
  const directory = readOnlySessionDirectory(workspaceId, session.id);
  mkdirSync(directory, { recursive: true });
  const registry = new SessionExecutionRegistry();
  registry.claim(session.id, "input");
  await assert.rejects(
    purgeSession(
      fakeContext(workspace(), registry),
      { sessionId: session.id, workspaceId },
      300,
    ),
    /still running/,
  );
  assert.equal(existsSync(directory), true);
});

test("the session_purge answer says purged and how much went, with no paths in errors", async () => {
  const dispatch = new DaemonDispatch();
  registerSessionPurgeHandlers(dispatch);
  const sent = [];
  const path = workspace();
  const ctx = {
    ...fakeContext(path),
    socket: { readyState: 1, send: (data) => sent.push(JSON.parse(data)) },
  };
  const session = privateChat();
  mkdirSync(readOnlySessionDirectory(workspaceId, session.id), {
    recursive: true,
  });
  await dispatch.dispatch(
    {
      id: "req1",
      type: "session_purge",
      payload: { sessionId: session.id, workspaceId },
    },
    ctx,
  );
  await dispatch.dispatch(
    {
      id: "req2",
      type: "session_purge",
      payload: { sessionId: "../etc", workspaceId },
    },
    ctx,
  );
  assert.deepEqual(sent[0], {
    id: "req1",
    type: "session_purge_result",
    payload: { sessionId: session.id, purged: true, removed: 1 },
  });
  assert.equal(sent[1].payload.purged, false);
  assert.equal(sent[1].payload.removed, 0);
  assert.ok(!sent[1].payload.error.includes("/"));
});

test("a purge removes the session's files left in the shared attachments, following no link and nothing outside", async () => {
  const path = workspace();
  const session = privateChat();
  const shared = join(path, ".foundry", "attachments");
  const outside = join(root, `outside-${randomUUID()}`);
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  mkdirSync(join(shared, "20261219", "b1"), { recursive: true });
  writeFileSync(join(shared, "20261219", "b1", "mine.png"), "mine");
  writeFileSync(join(shared, "20261219", "other.png"), "other upload");
  writeFileSync(join(path, "secret.txt"), "workspace file");
  symlinkSync(outside, join(shared, "escape"));
  symlinkSync(join(outside, "keep.txt"), join(shared, "link.txt"));
  const removed = await purgeSession(fakeContext(path), {
    sessionId: session.id,
    workspaceId,
    attachments: [
      "20261219/b1/mine.png",
      "link.txt",
      "../secret.txt",
      "20261219/../../secret.txt",
      "./20261219/other.png",
      join(path, "secret.txt"),
      join(outside, "keep.txt"),
      "escape/keep.txt",
      "20261219\\other.png",
      "20261219",
      "20261219/gone.png",
      42,
    ],
  });
  assert.equal(removed, 2);
  assert.equal(existsSync(join(shared, "20261219", "b1")), false);
  assert.equal(
    lstatSync(join(shared, "link.txt"), { throwIfNoEntry: false }),
    undefined,
  );
  assert.equal(
    readFileSync(join(shared, "20261219", "other.png"), "utf8"),
    "other upload",
  );
  assert.equal(
    readFileSync(join(path, "secret.txt"), "utf8"),
    "workspace file",
  );
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
  assert.ok(lstatSync(join(shared, "escape")).isSymbolicLink());
  // Asked again, everything is already gone.
  assert.equal(
    await purgeSession(fakeContext(path), {
      sessionId: session.id,
      workspaceId,
      attachments: ["20261219/b1/mine.png", "link.txt"],
    }),
    0,
  );
});

test("a run or steer of a purged session arriving late is refused, never started", async () => {
  const path = workspace();
  const session = privateChat();
  await purgeSession(fakeContext(path), {
    sessionId: session.id,
    workspaceId,
  });
  assert.equal(wasPurged(session.id), true);
  assert.equal(wasPurged(privateChat().id), false);
  const dispatch = new DaemonDispatch();
  registerSessionHandlers(dispatch);
  const sent = [];
  const accepted = [];
  const ctx = {
    ...fakeContext(path),
    once: false,
    state: {},
    socket: { readyState: 1, send: (data) => sent.push(JSON.parse(data)) },
    sessionTransport: {
      send: (type, payload) => sent.push({ type, payload }),
    },
    executions: { accept: (payload) => accepted.push(payload) },
  };
  await dispatch.dispatch(
    { id: "run1", type: "run_session", payload: { session } },
    ctx,
  );
  assert.deepEqual(accepted, []);
  const completed = sent.find((item) => item.type === "session_completed");
  assert.equal(completed.payload.sessionId, session.id);
  assert.equal(completed.payload.inputId, session.input.id);
  assert.match(completed.payload.error, /deleted/);
  await dispatch.dispatch(
    {
      id: "steer1",
      type: "steer_session",
      payload: { sessionId: session.id, message: "hello" },
    },
    ctx,
  );
  const steered = sent.find((item) => item.id === "steer1");
  assert.equal(steered.type, "session_steered");
  assert.match(steered.payload.error, /deleted/);
  assert.equal(
    existsSync(readOnlySessionDirectory(workspaceId, session.id)),
    false,
  );
});

test("a purge drops the session's turns held for a newer runner before anything else", async () => {
  const session = privateChat();
  const calls = [];
  const host = {
    dropHeld: (id) => {
      calls.push(["dropHeld", id]);
      return 1;
    },
    cancel: async (id) => {
      calls.push(["cancel", id]);
      return { stopped: true };
    },
  };
  await purgeSession(
    fakeContext(workspace()),
    { sessionId: session.id, workspaceId },
    1000,
    host,
  );
  assert.deepEqual(calls, [["dropHeld", session.id]]);
});
