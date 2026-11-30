import "./fixtures/native-test-homes.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceFolder } from "../dist/workspace/workspace-registration.js";
import {
  managedRoots,
  readPersonalAgentSettings,
} from "../dist/workspace/personal-agent-settings.js";
import { buildClaudeLaunchPlan } from "../dist/session/session-launch-options.js";
import { activeRuntimeKey } from "../dist/session/runner/active-runtimes.js";
import {
  forgetPersonalAgentFiles,
  personalAgentFilesRevision,
  withPersonalAgentSkills,
  writePersonalAgentFiles,
} from "../dist/session/personal-agent-files.js";
import { commitIdentity, git } from "../dist/candidate-store/execution-git.js";
import { daemonDeviceRegistration } from "../dist/daemon/workspace-ops.js";

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "foundry-pa-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("managed roots default to ~/Foundry, expand ~ and honour an empty list", (t) => {
  const dir = scratch(t);
  const home = join(dir, "home");
  const settings = join(dir, "personal-agent.json");
  assert.deepEqual(readPersonalAgentSettings(settings).managedRoots, [
    "~/Foundry",
  ]);
  assert.deepEqual(managedRoots(readPersonalAgentSettings(settings), home), [
    join(home, "Foundry"),
  ]);
  writeFileSync(
    settings,
    JSON.stringify({
      managedRoots: ["~/Projects", "relative/path", 7, "~/Projects", dir],
    }),
  );
  assert.deepEqual(managedRoots(readPersonalAgentSettings(settings), home), [
    join(home, "Projects"),
    dir,
  ]);
  writeFileSync(settings, JSON.stringify({ managedRoots: [] }));
  assert.deepEqual(managedRoots(readPersonalAgentSettings(settings), home), []);
});

test("the device reports its resolved managed roots", () => {
  const registration = daemonDeviceRegistration();
  assert.ok(Array.isArray(registration.device.managedRoots));
});

test("an empty project folder is created, with Git, only inside a managed root", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  const target = join(root, "notes", "garden");
  const created = await createWorkspaceFolder(
    target,
    { kind: "empty", gitInit: true },
    [root],
  );
  assert.equal(created, target);
  assert.ok(existsSync(join(target, ".git")));
});

test("a clone lands inside the managed root", async (t) => {
  const dir = scratch(t);
  const source = join(dir, "source");
  mkdirSync(source);
  await git(source, ["init", "-b", "main"]);
  writeFileSync(join(source, "README.md"), "hello\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "first"], { env: commitIdentity });
  const root = join(dir, "Foundry");
  const target = join(root, "copy");
  await createWorkspaceFolder(
    target,
    { kind: "clone", url: source, gitInit: false },
    [root],
  );
  assert.equal(readFileSync(join(target, "README.md"), "utf8"), "hello\n");
});

test("paths outside the managed roots, the root itself and relative paths are refused", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  mkdirSync(root);
  for (const path of [
    join(dir, "elsewhere"),
    join(root, "..", "sibling"),
    root,
  ]) {
    await assert.rejects(
      createWorkspaceFolder(path, { kind: "empty", gitInit: false }, [root]),
      /not inside one|already exists/,
    );
  }
  await assert.rejects(
    createWorkspaceFolder(
      join(dir, "elsewhere"),
      { kind: "empty", gitInit: false },
      [root],
    ),
    /not inside one/,
  );
  assert.equal(existsSync(join(dir, "elsewhere")), false);
  assert.equal(existsSync(join(dir, "sibling")), false);
  await assert.rejects(
    createWorkspaceFolder("Foundry/new", { kind: "empty", gitInit: false }, [
      root,
    ]),
    /absolute folder path/,
  );
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "new"),
      { kind: "empty", gitInit: false },
      [],
    ),
    /does not let the assistant create projects/,
  );
});

test("an existing target is never taken over", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  const existing = join(root, "mine");
  mkdirSync(existing, { recursive: true });
  writeFileSync(join(existing, "keep.txt"), "mine");
  await assert.rejects(
    createWorkspaceFolder(existing, { kind: "empty", gitInit: true }, [root]),
    /already exists/,
  );
  await assert.rejects(
    createWorkspaceFolder(
      existing,
      { kind: "clone", url: "https://example.invalid/r.git", gitInit: false },
      [root],
    ),
    /already exists/,
  );
  assert.equal(existsSync(join(existing, ".git")), false);
  assert.equal(readFileSync(join(existing, "keep.txt"), "utf8"), "mine");
  // A link inside the root to another folder inside it is taken too.
  symlinkSync(existing, join(root, "alias"));
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "alias"),
      { kind: "empty", gitInit: false },
      [root],
    ),
    /already exists/,
  );
});

test("a new empty folder gets create's files, in subfolders, mode 0644", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  const target = join(root, "Assistant");
  await createWorkspaceFolder(
    target,
    {
      kind: "empty",
      gitInit: true,
      files: [
        { path: "AGENTS.md", content: "# Assistant\n你好\n" },
        { path: "notes/README.md", content: "notes\n" },
      ],
    },
    [root],
  );
  assert.equal(
    readFileSync(join(target, "AGENTS.md"), "utf8"),
    "# Assistant\n你好\n",
  );
  assert.equal(
    readFileSync(join(target, "notes/README.md"), "utf8"),
    "notes\n",
  );
  assert.equal(statSync(join(target, "AGENTS.md")).mode & 0o777, 0o644);
  assert.ok(existsSync(join(target, ".git")));
});

test("create's files never leave the folder, overwrite or come with a clone", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  for (const path of [
    "",
    "/etc/AGENTS.md",
    join(dir, "outside.md"),
    "../outside.md",
    "notes/../../outside.md",
    "./AGENTS.md",
    "notes//a.md",
    "notes/",
    "a\0b",
    "notes\\a.md",
    "C:/a.md",
    ".git/hooks/post-checkout",
    ".GIT/config",
  ]) {
    const target = join(root, "refused");
    await assert.rejects(
      createWorkspaceFolder(
        target,
        { kind: "empty", gitInit: true, files: [{ path, content: "x" }] },
        [root],
      ),
      /relative path inside it/,
      JSON.stringify(path),
    );
    assert.equal(
      existsSync(target),
      false,
      `${JSON.stringify(path)} made nothing`,
    );
  }
  assert.equal(existsSync(join(dir, "outside.md")), false);
  // A file named twice is not written over; nothing is left behind.
  const twice = join(root, "twice");
  await assert.rejects(
    createWorkspaceFolder(
      twice,
      {
        kind: "empty",
        gitInit: false,
        files: [
          { path: "AGENTS.md", content: "first" },
          { path: "AGENTS.md", content: "second" },
        ],
      },
      [root],
    ),
    /EEXIST/,
  );
  assert.equal(existsSync(twice), false);
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "copy"),
      {
        kind: "clone",
        url: "https://example.invalid/r.git",
        gitInit: false,
        files: [{ path: "AGENTS.md", content: "x" }],
      },
      [root],
    ),
    /Only a new empty project folder takes files/,
  );
  assert.equal(existsSync(join(root, "copy")), false);
});

test("a symbolic link inside the root cannot lead the new folder out", async (t) => {
  const dir = scratch(t);
  const root = join(dir, "Foundry");
  const outside = join(dir, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  symlinkSync(outside, join(root, "escape"));
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "escape", "project"),
      { kind: "empty", gitInit: false },
      [root],
    ),
    /not inside one/,
  );
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "escape", "deeper", "project"),
      { kind: "empty", gitInit: false },
      [root],
    ),
    /not inside one/,
  );
  // A dangling link is refused as well, never followed.
  symlinkSync(join(outside, "planned"), join(root, "dangling"));
  await assert.rejects(
    createWorkspaceFolder(
      join(root, "dangling"),
      { kind: "empty", gitInit: false },
      [root],
    ),
    /not inside one|already exists/,
  );
  assert.equal(existsSync(join(outside, "project")), false);
  assert.equal(existsSync(join(outside, "deeper")), false);
  assert.equal(existsSync(join(outside, "planned")), false);
});

const files = [
  {
    path: "AGENTS.md",
    content: "You are Mo, the personal assistant of Ada inside Foundry.\n",
  },
  { path: ".foundry/assistant-examples.md", content: "# Examples\n" },
  {
    path: ".foundry/assistant-skills/assistant-projects/SKILL.md",
    content:
      "---\nname: assistant-projects\ndescription: Test project procedure.\n---\n",
  },
];
const claudeProfile = {
  id: "claude_native",
  runtime: "claude",
  label: "claude login",
  connectionType: "local_login",
};

test("the assistant's computer files are written with its run, and only them in a read-only channel", (t) => {
  const dir = scratch(t);
  const computer = {
    path: ".foundry/computers/cottoncpp.md",
    content: "# cottoncpp\n\naccounts: none\n",
  };
  const session = {
    id: "sess_pa_computers",
    prompt: "hello",
    workspaceId: "ws_pa_computers",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa_computers"));
  writePersonalAgentFiles(session, dir, [...files, computer]);
  assert.equal(
    readFileSync(join(dir, ".foundry", "computers", "cottoncpp.md"), "utf8"),
    computer.content,
  );
  const channelDir = scratch(t);
  const channel = {
    ...session,
    id: "sess_pa_channel_computers",
    workspaceAccess: "read",
  };
  writePersonalAgentFiles(channel, channelDir, [...files, computer]);
  assert.equal(
    readFileSync(
      join(channelDir, ".foundry", "computers", "cottoncpp.md"),
      "utf8",
    ),
    computer.content,
  );
  assert.equal(existsSync(join(channelDir, "AGENTS.md")), false);
});

test("the assistant's instructions are its folder's AGENTS.md, not an appended prompt", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_1",
    prompt: "hello",
    workspaceId: "ws_pa",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa"));
  writePersonalAgentFiles(session, dir, files);
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), files[0].content);
  assert.equal(
    readFileSync(join(dir, ".foundry", "assistant-examples.md"), "utf8"),
    files[1].content,
  );
  assert.equal(
    readFileSync(
      join(
        dir,
        ".foundry",
        "assistant-skills",
        "assistant-projects",
        "SKILL.md",
      ),
      "utf8",
    ),
    files[2].content,
  );
  for (const root of [".claude", ".agents"]) {
    assert.equal(
      realpathSync(join(dir, root, "skills", "assistant-projects")),
      realpathSync(
        join(dir, ".foundry", "assistant-skills", "assistant-projects"),
      ),
    );
  }
  const plan = buildClaudeLaunchPlan({
    workspacePath: dir,
    session,
    profile: claudeProfile,
  });
  assert.equal(plan.sdk.systemPrompt, undefined);
  // Only the files Foundry writes there; never outside the folder.
  assert.throws(
    () =>
      writePersonalAgentFiles(session, dir, [
        { path: "../escape.md", content: "x" },
      ]),
    /does not write/,
  );
});

test("assistant skills use one canonical copy and rewrite cleanly", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_skills",
    prompt: "hello",
    workspaceId: "ws_pa_skills",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa_skills"));
  writePersonalAgentFiles(session, dir, files);
  const canonical = join(
    dir,
    ".foundry",
    "assistant-skills",
    "assistant-projects",
  );
  const stale = join(canonical, "old-reference.md");
  writeFileSync(stale, "old");
  const userSkill = join(dir, ".claude", "skills", "user-method");
  mkdirSync(userSkill, { recursive: true });
  writeFileSync(
    join(userSkill, "SKILL.md"),
    "---\nname: user-method\ndescription: The person's own method.\n---\n",
  );

  writePersonalAgentFiles(session, dir, files);
  assert.equal(existsSync(stale), false);
  assert.ok(existsSync(join(userSkill, "SKILL.md")));

  writePersonalAgentFiles(session, dir, [
    {
      path: ".foundry/assistant-skills/assistant-handoff/SKILL.md",
      content:
        "---\nname: assistant-handoff\ndescription: Test handoff procedure.\n---\n",
    },
  ]);
  assert.equal(
    existsSync(join(dir, ".foundry", "assistant-skills", "assistant-projects")),
    false,
  );
  for (const root of [".claude", ".agents"]) {
    assert.equal(
      existsSync(join(dir, root, "skills", "assistant-projects")),
      false,
    );
    assert.equal(
      realpathSync(join(dir, root, "skills", "assistant-handoff")),
      realpathSync(
        join(dir, ".foundry", "assistant-skills", "assistant-handoff"),
      ),
    );
  }
  assert.ok(existsSync(join(userSkill, "SKILL.md")));
});

// A timer's turn or a continuation may start a new runtime in a run that
// carries no files: it keeps the last revision, so the same runtime key.
test("new instructions change the runtime key; a run without them keeps it", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_2",
    prompt: "hello",
    workspaceId: "ws_pa2",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa2"));
  const key = () => activeRuntimeKey("claude", dir, session, claudeProfile, {});
  writePersonalAgentFiles(session, dir, files);
  const first = key();
  writePersonalAgentFiles(session, dir, undefined);
  writePersonalAgentFiles(session, dir, []);
  assert.equal(key(), first);
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo. Today is Friday.\n" },
  ]);
  assert.notEqual(key(), first);
  // Another workspace's forgetting leaves it; its own drops it.
  forgetPersonalAgentFiles("ws_other");
  assert.ok(personalAgentFilesRevision(session.id));
  forgetPersonalAgentFiles("ws_pa2");
  assert.equal(personalAgentFilesRevision(session.id), undefined);
});

// Project summaries are facts the runtime reads on demand, not startup
// instructions: a digest change rewrites them without restarting the native
// conversation, and the manifest removes a project's file.
test("project summary changes keep the runtime key and remove stale files", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_projects",
    prompt: "hello",
    workspaceId: "ws_pa_projects",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa_projects"));
  const key = () => activeRuntimeKey("claude", dir, session, claudeProfile, {});
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo.\n" },
    { path: ".foundry/projects/.manifest", content: "budget.md\nblog.md\n" },
    { path: ".foundry/projects/budget.md", content: "# Budget\n" },
    { path: ".foundry/projects/blog.md", content: "# Blog\n" },
  ]);
  const first = key();
  assert.equal(
    readFileSync(join(dir, ".foundry", "projects", "budget.md"), "utf8"),
    "# Budget\n",
  );
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo.\n" },
    { path: ".foundry/projects/.manifest", content: "blog.md\n" },
    { path: ".foundry/projects/blog.md", content: "# Blog, revised\n" },
  ]);
  assert.equal(key(), first);
  assert.equal(
    existsSync(join(dir, ".foundry", "projects", "budget.md")),
    false,
  );
  assert.equal(
    readFileSync(join(dir, ".foundry", "projects", "blog.md"), "utf8"),
    "# Blog, revised\n",
  );
});

// The upkeep facts are refreshed whenever upkeep changes; the runtime reads
// them on demand, so a refresh never restarts the native conversation
// (DEV-252).
test("the upkeep facts file keeps the runtime key", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_upkeep",
    prompt: "hello",
    workspaceId: "ws_pa_upkeep",
    role: "personal_agent",
  };
  t.after(() => forgetPersonalAgentFiles("ws_pa_upkeep"));
  const key = () => activeRuntimeKey("claude", dir, session, claudeProfile, {});
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo.\n" },
    {
      path: ".foundry/upkeep.md",
      content: "# Upkeep\n\nNothing needs attention.\n",
    },
  ]);
  const first = key();
  // Every home run carries AGENTS.md too; only the facts file changed.
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo.\n" },
    {
      path: ".foundry/upkeep.md",
      content: "# Upkeep\n\n- Budget: 2 changes.\n",
    },
  ]);
  assert.equal(key(), first);
  assert.equal(
    readFileSync(join(dir, ".foundry", "upkeep.md"), "utf8"),
    "# Upkeep\n\n- Budget: 2 changes.\n",
  );
});

// A message channel's workspace is read-only for its sessions, yet Foundry
// writes its own facts there: the project index and summaries, never the
// person's AGENTS.md or the assistant's skills. A digest change to those
// facts keeps the runtime key there too.
test("a read-only channel workspace takes Foundry's project facts only", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_channel",
    prompt: "hello",
    workspaceId: "ws_channel",
    role: "personal_agent",
    workspaceAccess: "read",
  };
  t.after(() => forgetPersonalAgentFiles("ws_channel"));
  const key = () => activeRuntimeKey("claude", dir, session, claudeProfile, {});
  writePersonalAgentFiles(session, dir, [
    { path: "AGENTS.md", content: "You are Mo.\n" },
    {
      path: ".foundry/assistant-skills/assistant-projects/SKILL.md",
      content:
        "---\nname: assistant-projects\ndescription: Test project procedure.\n---\n",
    },
    { path: ".foundry/project-index.md", content: "# Projects\n" },
    { path: ".foundry/projects/.manifest", content: "budget.md\n" },
    { path: ".foundry/projects/budget.md", content: "# Budget\n" },
  ]);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(
    existsSync(join(dir, ".foundry", "assistant-skills", "assistant-projects")),
    false,
  );
  assert.equal(
    readFileSync(join(dir, ".foundry", "project-index.md"), "utf8"),
    "# Projects\n",
  );
  assert.equal(
    readFileSync(join(dir, ".foundry", "projects", "budget.md"), "utf8"),
    "# Budget\n",
  );
  const first = key();
  writePersonalAgentFiles(session, dir, [
    { path: ".foundry/project-index.md", content: "# Projects, revised\n" },
    { path: ".foundry/projects/.manifest", content: "budget.md\n" },
    { path: ".foundry/projects/budget.md", content: "# Budget, revised\n" },
  ]);
  assert.equal(key(), first);
  assert.equal(
    readFileSync(join(dir, ".foundry", "project-index.md"), "utf8"),
    "# Projects, revised\n",
  );
});

test("item runs provision current home rules and skills without a home turn", (t) => {
  const dir = scratch(t);
  const session = {
    id: "sess_pa_item",
    workspaceId: "ws_pa_item",
    role: "personal_agent",
    workspaceAccess: "read",
    assistantConversation: "item",
  };
  t.after(() => forgetPersonalAgentFiles(session.workspaceId));
  const handoff = ".foundry/previous-conversation.md";
  const upkeep = {
    path: ".foundry/upkeep.md",
    content: "Current upkeep facts.",
  };
  writePersonalAgentFiles(session, dir, [
    ...files,
    upkeep,
    { path: handoff, content: "Item-specific handoff." },
  ]);
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), files[0].content);
  assert.equal(readFileSync(join(dir, upkeep.path), "utf8"), upkeep.content);
  assert.equal(existsSync(join(dir, handoff)), false);
  const first = personalAgentFilesRevision(session.id);
  const skillFile = join(dir, files[2].path);
  const inode = statSync(skillFile).ino;
  writePersonalAgentFiles(session, dir, files);
  assert.equal(statSync(skillFile).ino, inode);

  writeFileSync(join(dir, handoff), "Home-only handoff.");
  const rule = {
    path: "AGENTS.md",
    content:
      "<!-- foundry:managed:start -->\nUpdated rules.\n<!-- foundry:managed:end -->",
    managedBlock: true,
  };
  const skill = { ...files[2], content: files[2].content + "\nNew procedure." };
  writePersonalAgentFiles(session, dir, [rule, skill]);
  const rules = readFileSync(join(dir, rule.path), "utf8");
  assert.ok(rules.includes("Updated rules."));
  assert.ok(rules.includes(files[0].content));
  assert.notEqual(personalAgentFilesRevision(session.id), first);
  assert.equal(readFileSync(join(dir, handoff), "utf8"), "Home-only handoff.");
  const managed = withPersonalAgentSkills({ pluginDir: "", skills: [] }, dir);
  assert.deepEqual(
    managed.skills.map(({ name, source }) => [name, source]),
    [["assistant-projects", "assistant"]],
  );
  for (const root of [".claude", ".agents"]) {
    const native = join(dir, root, "skills", "assistant-projects", "SKILL.md");
    assert.equal(readFileSync(native, "utf8"), skill.content);
  }
});

test("only a personal_agent session takes the assistant's files", (t) => {
  const dir = scratch(t);
  const chat = { id: "sess_chat_1", prompt: "hi", workspaceId: "ws_1" };
  writePersonalAgentFiles(chat, dir, files);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(personalAgentFilesRevision(chat.id), undefined);
});
