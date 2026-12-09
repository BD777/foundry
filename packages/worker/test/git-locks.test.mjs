import assert from "node:assert/strict";
import test from "node:test";
import { spawn, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  argvNamesRepository,
  clearStaleGitLocks,
  gitLocks,
  liveGitIn,
  lockedRepositoryError,
} = await import("../dist/skills/git-locks.js");
const { getPlatformHost } = await import("../dist/platform/host/index.js");

function repository() {
  const dir = mkdtempSync(join(tmpdir(), "git-locks-"));
  execFileSync("git", ["init", "--quiet", dir]);
  return dir;
}

function lock(path, minutesOld) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  const at = new Date(Date.now() - minutesOld * 60_000);
  utimesSync(path, at, at);
}

test("a stale lock is removed only when no git process works in the repository", async () => {
  const dir = repository();
  const shallow = join(dir, ".git", "shallow.lock");
  const ref = join(dir, ".git", "refs", "heads", "main.lock");
  const fresh = join(dir, ".git", "index.lock");
  lock(shallow, 26 * 24 * 60);
  lock(ref, 30);
  lock(fresh, 1);
  assert.deepEqual(gitLocks(dir).sort(), [fresh, ref, shallow].sort());
  const logged = [];

  const held = await clearStaleGitLocks(dir, {
    live: async () => true,
    log: (line) => logged.push(line),
  });
  assert.deepEqual(held, [], "a live git process keeps every lock");
  assert.ok(existsSync(shallow));

  const removed = await clearStaleGitLocks(dir, {
    live: async () => false,
    log: (line) => logged.push(line),
  });
  assert.deepEqual(removed.sort(), [ref, shallow].sort());
  assert.equal(existsSync(shallow) || existsSync(ref), false);
  assert.ok(existsSync(fresh), "a fresh lock stays");
  assert.equal(logged.length, 2);
  assert.match(
    logged[0],
    /Removed a stale git lock .*\.lock \(\d+ min old, no git process in the repository\)/,
  );
  assert.equal(
    lockedRepositoryError(
      new Error(`fatal: Unable to create '${shallow}': File exists.`),
    ),
    true,
  );
  assert.equal(
    lockedRepositoryError(new Error("fatal: couldn't find remote ref")),
    false,
  );
});

test(
  "a git process working in the repository is seen on Linux",
  { skip: process.platform !== "linux" },
  async (t) => {
    const dir = repository();
    assert.equal(await liveGitIn(dir), false);
    // git cat-file --batch waits on its input, working in the repository.
    const child = spawn("git", ["cat-file", "--batch"], {
      cwd: dir,
      stdio: ["pipe", "ignore", "ignore"],
    });
    t.after(() => child.kill());
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(await liveGitIn(dir), true);
    assert.equal(
      await liveGitIn(repository()),
      false,
      "another repository is free",
    );
    child.kill();
    await new Promise((done) => child.on("close", done));

    // The Worker runs git with -C from another folder.
    const elsewhere = spawn("git", ["-C", dir, "cat-file", "--batch"], {
      cwd: tmpdir(),
      stdio: ["pipe", "ignore", "ignore"],
    });
    t.after(() => elsewhere.kill());
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(await liveGitIn(dir), true, "a git -C <repository> process");
  },
);

test("a git command line names its repository with -C, --git-dir or --work-tree", () => {
  const dir = "/tmp/cache/repo";
  assert.equal(argvNamesRepository(["git", "-C", dir, "fetch"], dir), true);
  assert.equal(
    argvNamesRepository(["git", `--git-dir=${dir}/.git`, "status"], dir),
    true,
  );
  assert.equal(
    argvNamesRepository(["git", "--work-tree", `${dir}/sub`, "status"], dir),
    true,
  );
  assert.equal(
    argvNamesRepository(["git", "-C", "/tmp/cache/repo2", "fetch"], dir),
    false,
  );
  assert.equal(argvNamesRepository(["git", "fetch", dir], dir), false);
});

test("on macOS lsof and ps name the git processes; where the host cannot tell, nothing is removed", async (t) => {
  const dir = repository();
  const bin = mkdtempSync(join(tmpdir(), "fake-lsof-"));
  const listing = join(bin, "listing");
  const processes = join(bin, "processes");
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\ncat "${listing}"\n`);
  chmodSync(join(bin, "lsof"), 0o755);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\ncat "${processes}"\n`);
  chmodSync(join(bin, "ps"), 0o755);
  writeFileSync(processes, "4100 /bin/zsh -zsh\n");
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = `${bin}:${path}`;
  const darwin = getPlatformHost("darwin");
  writeFileSync(listing, `p4242\nfcwd\nn${join(dir, "sub")}\n`);
  assert.equal(liveGitIn(dir, darwin), true, "a git process in the repository");
  writeFileSync(listing, "p4242\nfcwd\nn/elsewhere\n");
  assert.equal(liveGitIn(dir, darwin), false, "git processes elsewhere only");
  writeFileSync(processes, `4242 /usr/bin/git git -C ${dir} fetch --depth 1\n`);
  assert.equal(
    liveGitIn(dir, darwin),
    true,
    "a git -C <repository> process, seen by ps",
  );

  const windows = getPlatformHost("win32");
  assert.equal(
    liveGitIn(dir, windows),
    true,
    "where it cannot be told, a holder is assumed",
  );
  lock(join(dir, ".git", "shallow.lock"), 60);
  assert.deepEqual(
    await clearStaleGitLocks(dir, {
      live: (repo) => liveGitIn(repo, windows),
      log: () => {},
    }),
    [],
  );
});
