import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  canonical,
  insidePath as inside,
  isInside as isInsidePath,
  relativeInside as isRelativeInside,
  samePath,
  tildePath as showPath,
  within as isWithin,
} from "../dist/platform/paths.js";

const isInside = (root, path) => isInsidePath(root, path, posix);
const insidePath = (root, path) => inside(root, path, posix);
const within = (root, path) => isWithin(root, path, posix);
const relativeInside = (path) => isRelativeInside(path, posix);
const tildePath = (path, home) => showPath(path, home, posix);

test("Windows paths compare drive letters, case and path segments", () => {
  const root = win32.join("D:\\", "用户 One", ".foundry");
  const child = win32.join(root, "..cache", "log");
  assert.equal(
    inside(root.toUpperCase(), child, win32),
    win32.join("..cache", "log"),
  );
  assert.equal(isWithin(root, root.toUpperCase(), win32), true);
  assert.equal(isInsidePath(root, `${root}-other\\log`, win32), false);
  assert.equal(isInsidePath(root, child.replace(/^D:/, "E:"), win32), false);
  assert.equal(isRelativeInside("../outside", win32), false);
  assert.equal(isRelativeInside("E:outside", win32), false);
  assert.equal(showPath(child, win32.dirname(root), win32), child);
});

test("isInside compares by segment and excludes the root itself", () => {
  assert.equal(isInside("/a/b", "/a/b/c"), true);
  assert.equal(isInside("/a/b/", "/a/b/c/d"), true);
  assert.equal(isInside("/a/b", "/a/b"), false);
  assert.equal(isInside("/a/b", "/a/bc"), false);
  assert.equal(isInside("/a/b", "/a"), false);
  assert.equal(isInside("/a/b", "/a/b/../c"), false);
  // A name that only begins with dots stays inside (was refused by
  // startsWith("..") copies).
  assert.equal(isInside("/a", "/a/..cache"), true);
  assert.equal(isInside("/", "/etc"), true);
});

test("within also accepts the root", () => {
  assert.equal(within("/a/b", "/a/b"), true);
  assert.equal(within("/a/b/", "/a/b"), true);
  assert.equal(within("/a/b", "/a/b/c"), true);
  assert.equal(within("/a/b", "/a/bc"), false);
  assert.equal(within("/a/b", "/a/b/c/../../x"), false);
});

test("insidePath returns the relative path only when inside", () => {
  assert.equal(insidePath("/a", "/a/b/c"), "b/c");
  assert.equal(insidePath("/a", "/a/..b"), "..b");
  assert.equal(insidePath("/a", "/a"), undefined);
  assert.equal(insidePath("/a", "/b"), undefined);
  assert.equal(relativeInside(".."), false);
  assert.equal(relativeInside("../x"), false);
  assert.equal(relativeInside("..x"), true);
  assert.equal(relativeInside(""), false);
});

test("tildePath shows paths in the home folder as a person types them", () => {
  assert.equal(
    tildePath("/home/me/.foundry/bin", "/home/me"),
    "~/.foundry/bin",
  );
  assert.equal(tildePath("/home/me", "/home/me"), "~");
  assert.equal(tildePath("/home/meadow/x", "/home/me"), "/home/meadow/x");
  assert.equal(tildePath("/opt/x", "/home/me"), "/opt/x");
});

test("samePath follows a linked path to the directory it names", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-same-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const real = join(root, "real");
  const linked = join(root, "linked");
  const other = join(root, "other");
  await mkdir(real);
  await mkdir(other);
  await symlink(
    real,
    linked,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.equal(
    canonical(join(linked, "待创建")),
    join(canonical(real), "待创建"),
  );
  assert.equal(samePath(real, real), true);
  assert.equal(samePath(real, `${real}/`), true);
  assert.equal(samePath(linked, real), true);
  assert.equal(samePath(other, real), false);
  assert.equal(samePath(join(root, "missing"), real), false);
  assert.equal(samePath("", real), false);
});

test("workspace browser and registration resolve Windows drive roots independently of cwd", async () => {
  const { windowsDevicePaths } = await import("@bd777/foundry-protocol");
  const {
    resolveBrowserFolderPath,
    resolveExistingFolderInput,
    workspaceFolderName,
  } = await import("../dist/platform/workspace-folder-path.js");
  const host = {
    syntax: windowsDevicePaths,
    home: () => "C:\\Users\\test",
    resolve: (...parts) => win32.resolve("C:\\Users\\test\\.foundry", ...parts),
  };
  for (const input of ["C:", "C:/", "C:\\"]) {
    assert.equal(resolveBrowserFolderPath(input, host), "C:\\");
    assert.equal(resolveExistingFolderInput(input, host), "C:\\");
  }
  assert.equal(workspaceFolderName("C:\\", windowsDevicePaths), "C:\\");
  assert.equal(
    resolveBrowserFolderPath("~\\Documents", host),
    "C:\\Users\\test\\Documents",
  );
  assert.equal(resolveBrowserFolderPath("D:/", host), "D:\\");
  assert.equal(
    resolveBrowserFolderPath("//server/share/", host),
    "\\\\server\\share\\",
  );
  for (const invalid of ["C:Users", "\\Users", "//server", "//?/C:/"]) {
    assert.throws(
      () => resolveBrowserFolderPath(invalid, host),
      /drive letter/,
    );
    assert.throws(
      () => resolveExistingFolderInput(invalid, host),
      /drive letter/,
    );
  }
});

test(
  "native Windows listing starts at the drive root from a nested cwd",
  { skip: process.platform !== "win32" },
  async () => {
    const { safeDirectoryListing } =
      await import("../dist/session/files/workspace-files.js");
    const cwd = process.cwd();
    const dir = await mkdtemp(join(tmpdir(), "fdy-drive-lookup-"));
    const root = win32.parse(dir).root;
    try {
      process.chdir(dir);
      const entries = safeDirectoryListing(root);
      assert.ok(entries.length > 0);
      assert.deepEqual(safeDirectoryListing(root.slice(0, 2)), entries);
      assert.deepEqual(
        safeDirectoryListing(root.replaceAll("\\", "/")),
        entries,
      );
      assert.ok(entries.every(({ path }) => win32.dirname(path) === root));
    } finally {
      process.chdir(cwd);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
