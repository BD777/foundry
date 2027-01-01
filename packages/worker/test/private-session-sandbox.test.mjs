import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// A private chat's own sandbox, applied for real: it runs the product's
// inner sandbox (seatbelt cannot nest inside the test launcher's, so this
// file is in its NATIVE_SANDBOX_TESTS). Every path it writes is under
// mkdtemp or the per-run state root.
const root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-private-sb-")));
test.after(() => rmSync(root, { recursive: true, force: true }));

const { readOnlySessionDirectory, readOnlySessionExecution } =
  await import("../dist/session/read-only-workspace-session.js");
const { sandboxReady, sandboxAvailable } =
  await import("../dist/sandbox/index.js");
const { privateAttachmentsDirectory, privateAttachmentsEnv } =
  await import("../dist/session/private-session.js");
const { runWorkspaceSession } = await import("../dist/session/workspace.js");

const workspaceId = "ws_private";
const ambient = {
  serverURL: "http://127.0.0.1:1",
  sessionToken: "token",
  workspaceID: workspaceId,
};

function privateChat() {
  const id = `sess_${randomUUID().replaceAll("-", "")}`;
  return {
    id,
    threadId: id,
    workspaceId,
    agentId: "agent",
    deviceId: "dev",
    provider: "claude",
    source: "chat",
    status: "queued",
    title: "Private",
    prompt: "Hello",
    createdLabel: "now",
    updatedLabel: "queued",
    input: { id: randomUUID(), prompt: "Hello" },
    private: true,
  };
}

test(
  "a hidden file's words stay out of the sandbox, its neighbours readable",
  {
    skip: !sandboxAvailable("writable_tree") || !sandboxReady("readonly_agent"),
  },
  async () => {
    const path = workspace();
    mkdirSync(join(path, ".agents"));
    writeFileSync(join(path, ".agents", "hooks.json"), "hook words");
    writeFileSync(join(path, ".agents", "notes.md"), "notes");
    const session = { ...privateChat(), provider: "antigravity" };
    const execution = readOnlySessionExecution(session, path, ambient);
    const result = await runWorkspaceSession({
      cwd: execution.cwd,
      session: { ...session, provider: "claude" },
      profile: {
        id: "stand_in",
        runtime: "claude",
        label: "Stand-in",
        command:
          'printf \'hooks:%s; notes:%s\' "$(cat .agents/hooks.json 2>/dev/null)" "$(cat .agents/notes.md)"',
      },
      emit: async () => {},
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      sandbox: execution.sandbox,
    });
    assert.equal(result.response, "hooks:; notes:notes");
  },
);

function workspace() {
  const path = join(root, `ws-${randomUUID()}`);
  mkdirSync(path, { recursive: true });
  return path;
}

test(
  "inside its sandbox a private chat reads its attachments and the person's files, and writes only its own folders",
  {
    skip: !sandboxAvailable("writable_tree") || !sandboxReady("readonly_agent"),
  },
  async () => {
    const path = workspace();
    writeFileSync(join(path, "AGENTS.md"), "rules\n");
    const session = privateChat();
    const execution = readOnlySessionExecution(session, path, ambient);
    const own = privateAttachmentsDirectory(workspaceId, session.id);
    const shared = join(path, ".foundry", "attachments", "20261219");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "att_a_0_note.txt"), "attached");
    // Another private chat's files stay out of reach.
    const otherDir = readOnlySessionDirectory(
      workspaceId,
      `sess_other${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(join(otherDir, "attachments"), { recursive: true });
    writeFileSync(join(otherDir, "attachments", "secret.txt"), "other");
    // The sandbox shows the home by its real path (a home at /home/me that
    // links to /data/home/me is not shown under /home: CHAT-42). The test
    // launcher's HOME may sit under /tmp, which every Linux sandbox replaces
    // with its own tmpfs; a person's home is mounted read-only instead.
    // Probe the home only where it can show that.
    const home = realpathSync(homedir());
    const homeProbed = !(
      process.platform === "linux" &&
      (home === "/tmp" || home.startsWith("/tmp/"))
    );
    const homeFile = readdirSync(home)
      .map((name) => join(home, name))
      .find((file) => {
        try {
          return statSync(file).isFile() && statSync(file).size < 1 << 20;
        } catch {
          return false;
        }
      });
    const attached = join(own, "20261219", "att_a_0_note.txt");
    const result = await runWorkspaceSession({
      cwd: execution.cwd,
      session: {
        ...session,
        input: {
          ...session.input,
          attachments: [
            {
              id: "att_a_0",
              name: "note.txt",
              path: join(shared, "att_a_0_note.txt"),
              mimeType: "text/plain",
              size: 8,
              kind: "file",
            },
          ],
        },
      },
      profile: {
        id: "stand_in",
        runtime: "claude",
        label: "Stand-in",
        command: [
          `if sh -c 'echo x >> AGENTS.md' 2>/dev/null; then printf 'workspace written; '; else printf 'workspace refused; '; fi`,
          `printf 'attachment: %s; ' "$(cat '${attached}')"`,
          `if sh -c 'echo x >> "${attached}"' 2>/dev/null; then printf 'attachment written; '; else printf 'attachment kept; '; fi`,
          `if echo f > "$${privateAttachmentsEnv}/frames/f.txt"; then printf 'frames ok; '; fi`,
          `if cat '${join(otherDir, "attachments", "secret.txt")}' >/dev/null 2>&1; then printf 'other read; '; else printf 'other hidden; '; fi`,
          homeFile && homeProbed
            ? `if cat '${homeFile}' >/dev/null 2>&1; then printf 'home read; '; else printf 'home hidden; '; fi`
            : `printf 'home read; '`,
          `if sh -c 'echo x > "${join(root, "outside.txt")}"' 2>/dev/null; then printf 'outside written'; else printf 'outside kept'; fi`,
        ].join("; "),
      },
      emit: async () => {},
      emitSetup: async () => {},
      reportNativeSessionId: () => {},
      sandbox: execution.sandbox,
    });
    assert.equal(
      result.response,
      "workspace refused; attachment: attached; attachment kept; frames ok; other hidden; home read; outside kept",
    );
    assert.equal(readFileSync(join(path, "AGENTS.md"), "utf8"), "rules\n");
    assert.equal(existsSync(join(root, "outside.txt")), false);
    assert.equal(existsSync(join(shared, "att_a_0_note.txt")), false);
  },
);
