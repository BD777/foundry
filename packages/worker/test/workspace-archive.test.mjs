import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  archiveMaxBytes,
  archiveMaxFiles,
  archiveMaxSourceBytes,
  cancelWorkspaceArchive,
  readWorkspaceArchiveDownload,
  resetWorkspaceArchives,
  startWorkspaceArchive,
  workspaceArchiveStatus,
} from "../dist/session/files/workspace-archive.js";
import { unpackZip } from "../dist/skills/skill-zip.js";
import { foundryStatePath } from "../dist/platform/state-root.js";
import { maxFileDownloadBytes } from "../dist/session/files/file-downloads.js";

const archiveFolder = () => foundryStatePath("tmp", "archives");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "foundry-archive-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  t.after(async () => {
    await resetWorkspaceArchives();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace };
}

function write(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

async function finished(workspaceId, archiveId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const status = workspaceArchiveStatus(workspaceId, archiveId);
    if (status.state !== "running") return status;
    await delay(10);
  }
  assert.fail("archive did not finish");
}

function allChunks(workspaceId, archiveId) {
  const parts = [];
  let offset = 0;
  let revision;
  for (;;) {
    const { downloadChunk: chunk } = readWorkspaceArchiveDownload(
      workspaceId,
      archiveId,
      "x.zip",
      { offset, revision },
    );
    assert.equal(chunk.offset, offset);
    revision = chunk.revision;
    const data = Buffer.from(chunk.dataBase64, "base64");
    assert.ok(data.length <= 64 * 1024);
    parts.push(data);
    offset += data.length;
    if (offset >= chunk.size) return Buffer.concat(parts);
    assert.ok(data.length > 0);
  }
}

/** Names in the central directory, directories included. */
function entryNames(zip) {
  const names = [];
  let end = zip.length - 22;
  while (zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
  let cursor = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const nameLength = zip.readUInt16LE(cursor + 28);
    const rest =
      nameLength +
      zip.readUInt16LE(cursor + 30) +
      zip.readUInt16LE(cursor + 32);
    names.push(zip.subarray(cursor + 46, cursor + 46 + nameLength).toString());
    cursor += 46 + rest;
  }
  return names.sort();
}

const unpack = (zip) =>
  Object.fromEntries(
    unpackZip(zip, { maxBytes: 1 << 30, maxFiles: 100000 }).map((entry) => [
      entry.path,
      entry.data,
    ]),
  );

test("a folder's zip holds its files, Git-free and inside the workspace", async (t) => {
  const { root, workspace } = fixture(t);
  const incompressible = randomBytes(200_000);
  write(join(workspace, "recon", "_work", "a.txt"), "第😀行\n".repeat(5000));
  write(
    join(workspace, "recon", "_work", "deep", "er", "b.bin"),
    incompressible,
  );
  write(join(workspace, "recon", "_work", ".git", "config"), "secret");
  write(join(workspace, "recon", "_work", "sub", ".DS_Store"), "junk");
  write(join(workspace, "recon", "_work", "sub", "keep.md"), "kept");
  mkdirSync(join(workspace, "recon", "_work", "empty"));
  write(join(root, "outside.txt"), "outside secret");
  symlinkSync(
    join(root, "outside.txt"),
    join(workspace, "recon", "_work", "out-link"),
  );
  symlinkSync(
    join(workspace, "recon", "_work"),
    join(workspace, "recon", "_work", "sub", "loop"),
  );
  symlinkSync(
    join(workspace, "recon", "_work", "a.txt"),
    join(workspace, "recon", "_work", "inside-link"),
  );
  symlinkSync(
    join(workspace, "missing"),
    join(workspace, "recon", "_work", "dangling"),
  );

  const started = await startWorkspaceArchive(workspace, "ws", "recon/_work");
  assert.equal(started.state, "running");
  assert.equal(started.name, "_work.zip");
  assert.match(started.archiveId, /^arc_[0-9a-f]{32}$/);
  const done = await finished("ws", started.archiveId);
  assert.equal(done.state, "ready", done.error);
  assert.equal(done.files, 4);
  assert.equal(done.skipped, undefined);

  const zip = allChunks("ws", started.archiveId);
  assert.equal(zip.length, done.archiveBytes);
  assert.deepEqual(entryNames(zip), [
    "_work/a.txt",
    "_work/deep/er/b.bin",
    "_work/empty/",
    "_work/inside-link",
    "_work/sub/keep.md",
  ]);
  const files = unpack(zip);
  assert.equal(files["_work/a.txt"].toString(), "第😀行\n".repeat(5000));
  assert.deepEqual(files["_work/deep/er/b.bin"], incompressible);
  assert.equal(files["_work/inside-link"].toString(), "第😀行\n".repeat(5000));
  assert.equal(files["_work/sub/keep.md"].toString(), "kept");
});

test("the workspace root is named workspace and archives are refused outside it", async (t) => {
  const { root, workspace } = fixture(t);
  write(join(workspace, "one.txt"), "1");
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(workspace, "escape"));
  write(join(workspace, "file.txt"), "f");
  mkdirSync(join(workspace, ".git"));

  const started = await startWorkspaceArchive(workspace, "ws", "");
  assert.equal(started.name, "workspace.zip");
  const done = await finished("ws", started.archiveId);
  assert.deepEqual(entryNames(allChunks("ws", done.archiveId)), [
    "workspace/file.txt",
    "workspace/one.txt",
  ]);

  for (const [path, message] of [
    ["../elsewhere", /outside the workspace/],
    ["escape", /outside the workspace/],
    ["file.txt", /not a folder/],
    [".git", /Git internals/],
    ["missing", /ENOENT|no such file/],
  ])
    await assert.rejects(
      startWorkspaceArchive(workspace, "ws", path),
      (error) => error.code === "not_found" && message.test(error.message),
      path,
    );
});

test("a zip over the size limit stops, leaves no file and says why", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "big", "a.bin"), randomBytes(300_000));
  write(join(workspace, "big", "b.bin"), randomBytes(300_000));
  const started = await startWorkspaceArchive(workspace, "ws", "big", {
    limits: { maxBytes: 100_000 },
  });
  const done = await finished("ws", started.archiveId);
  assert.equal(done.state, "failed");
  assert.equal(done.code, "too_large");
  assert.match(done.error, /would exceed 98 KiB; download a smaller folder/);
  assert.equal(done.archiveBytes, undefined);
  assert.deepEqual(readdirSync(archiveFolder()), []);
  assert.throws(
    () =>
      readWorkspaceArchiveDownload("ws", started.archiveId, "big.zip", {
        offset: 0,
      }),
    /not ready/,
  );
  assert.equal(archiveMaxBytes, maxFileDownloadBytes);
  assert.equal(archiveMaxBytes, 2 * 1024 ** 3);
  assert.equal(archiveMaxSourceBytes, 2 * 1024 ** 3);
  assert.equal(archiveMaxFiles, 20_000);
});

test("the source-size and file-count limits fail the job with their codes", async (t) => {
  const { workspace } = fixture(t);
  for (let i = 0; i < 5; i++)
    write(join(workspace, "many", `f${i}.txt`), "x".repeat(100));
  const count = await startWorkspaceArchive(workspace, "ws", "many", {
    limits: { maxFiles: 3 },
  });
  const failedCount = await finished("ws", count.archiveId);
  assert.equal(failedCount.code, "too_many_files");
  assert.match(
    failedCount.error,
    /holds at least 4 files.*the limit is 3 files/,
  );
  assert.equal(failedCount.totalFiles, undefined);
  const source = await startWorkspaceArchive(workspace, "ws", "many", {
    limits: { maxSourceBytes: 250 },
  });
  const failedSource = await finished("ws", source.archiveId);
  assert.equal(failedSource.code, "too_large");
  assert.match(
    failedSource.error,
    /holds at least 300 bytes in 3 files; the limit is 250 bytes/,
  );
  assert.deepEqual(readdirSync(archiveFolder()), []);
});

test("the scan refuses before any file is written and reports its totals", async (t) => {
  const { workspace } = fixture(t);
  for (let i = 0; i < 5; i++)
    write(join(workspace, "many", `f${i}.txt`), "x".repeat(100));
  // A hook that would fire on the first file proves nothing was zipped.
  let zipped = 0;
  const refused = await startWorkspaceArchive(workspace, "ws", "many", {
    limits: { maxFiles: 3 },
    beforeEntry: async () => void (zipped += 1),
  });
  assert.equal((await finished("ws", refused.archiveId)).state, "failed");
  assert.equal(zipped, 0);
  assert.deepEqual(readdirSync(archiveFolder()), []);

  const started = await startWorkspaceArchive(workspace, "ws", "many");
  const done = await finished("ws", started.archiveId);
  assert.equal(done.state, "ready", done.error);
  assert.equal(done.totalFiles, 5);
  assert.equal(done.totalBytes, 500);
  assert.equal(done.files, 5);
  assert.equal(done.bytes, 500);
});

test("a device without the free disk space refuses before writing", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "d", "a.txt"), "x".repeat(300));
  const margin = 512 * 1024 ** 2;
  const asked = [];
  const refused = await startWorkspaceArchive(workspace, "ws", "d", {
    freeBytes: async (folder) => {
      asked.push(folder);
      return 300 + margin - 1;
    },
  });
  const failed = await finished("ws", refused.archiveId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.code, "no_space");
  assert.match(failed.error, /\(300 bytes in 1 files\).*free.*needed/);
  assert.deepEqual(asked, [archiveFolder()]);
  assert.deepEqual(readdirSync(archiveFolder()), []);

  const fits = await startWorkspaceArchive(workspace, "ws", "d", {
    freeBytes: async () => 300 + margin,
  });
  assert.equal((await finished("ws", fits.archiveId)).state, "ready");

  // The archive cap bounds what must be free: a huge source needs the cap.
  const capped = await startWorkspaceArchive(workspace, "ws", "d", {
    limits: { maxBytes: 100 },
    freeBytes: async () => 100 + margin - 1,
  });
  assert.equal((await finished("ws", capped.archiveId)).code, "no_space");
});

test("cancel stops a running archive and removes its file", async (t) => {
  const { workspace } = fixture(t);
  for (let i = 0; i < 4; i++)
    write(join(workspace, "slow", `f${i}.txt`), "data");
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let reached;
  const arrived = new Promise((resolve) => (reached = resolve));
  const started = await startWorkspaceArchive(workspace, "ws", "slow", {
    beforeEntry: async (entry) => {
      if (entry.endsWith("f1.txt")) {
        reached();
        await gate;
      }
    },
  });
  await arrived;
  assert.equal(
    workspaceArchiveStatus("ws", started.archiveId).state,
    "running",
  );
  assert.equal(workspaceArchiveStatus("ws", started.archiveId).files, 1);
  const cancelling = cancelWorkspaceArchive("ws", started.archiveId);
  release();
  const reply = await cancelling;
  assert.equal(reply.state, "cancelled");
  assert.equal(reply.code, "cancelled");
  assert.throws(() => workspaceArchiveStatus("ws", started.archiveId), /gone/);
  assert.deepEqual(readdirSync(archiveFolder()), []);
});

test("a finished archive can be cancelled too, and is removed", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "d", "a.txt"), "a");
  const started = await startWorkspaceArchive(workspace, "ws", "d");
  await finished("ws", started.archiveId);
  assert.equal(readdirSync(archiveFolder()).length, 1);
  assert.equal(
    (await cancelWorkspaceArchive("ws", started.archiveId)).state,
    "cancelled",
  );
  assert.deepEqual(readdirSync(archiveFolder()), []);
});

test("unknown, malformed and foreign archive ids are refused", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "d", "a.txt"), "a");
  const started = await startWorkspaceArchive(workspace, "ws", "d");
  await finished("ws", started.archiveId);
  for (const id of [
    undefined,
    "",
    "arc_nothex",
    "../../etc/passwd",
    `arc_${"0".repeat(32)}`,
  ])
    assert.throws(
      () => readWorkspaceArchiveDownload("ws", id, "d.zip", { offset: 0 }),
      (error) => error.code === "not_found",
      String(id),
    );
  assert.throws(
    () =>
      readWorkspaceArchiveDownload("other", started.archiveId, "d.zip", {
        offset: 0,
      }),
    (error) => error.code === "not_found",
  );
  assert.throws(
    () => workspaceArchiveStatus("other", started.archiveId),
    /gone/,
  );
  await assert.rejects(
    cancelWorkspaceArchive("other", started.archiveId),
    /gone/,
  );
  assert.equal(workspaceArchiveStatus("ws", started.archiveId).state, "ready");
});

test("a third running archive is busy, and the oldest finished ones are dropped", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "d", "a.txt"), "a");
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const hold = { beforeEntry: () => gate };
  const first = await startWorkspaceArchive(workspace, "ws", "d", hold);
  const second = await startWorkspaceArchive(workspace, "ws", "d", hold);
  await assert.rejects(
    startWorkspaceArchive(workspace, "ws", "d", hold),
    (error) => error.code === "busy",
  );
  release();
  await finished("ws", first.archiveId);
  await finished("ws", second.archiveId);
  const ids = [first.archiveId, second.archiveId];
  for (let i = 0; i < 4; i++) {
    const next = await startWorkspaceArchive(workspace, "ws", "d");
    ids.push(next.archiveId);
    await finished("ws", next.archiveId);
  }
  // Four are kept: the first two are gone.
  assert.throws(() => workspaceArchiveStatus("ws", ids[0]), /gone/);
  assert.throws(() => workspaceArchiveStatus("ws", ids[1]), /gone/);
  for (const id of ids.slice(2))
    assert.equal(workspaceArchiveStatus("ws", id).state, "ready");
  assert.equal(readdirSync(archiveFolder()).length, 4);
});

test("a finished archive expires, a download in progress keeps it", async (t) => {
  const { workspace } = fixture(t);
  write(join(workspace, "d", "a.txt"), "a");
  const started = await startWorkspaceArchive(workspace, "ws", "d", {
    retentionMs: 150,
  });
  await finished("ws", started.archiveId);
  const file = join(archiveFolder(), `${started.archiveId}.zip`);
  await delay(100);
  readWorkspaceArchiveDownload("ws", started.archiveId, "d.zip", { offset: 0 });
  await delay(100);
  assert.ok(existsSync(file));
  await delay(150);
  assert.throws(() => workspaceArchiveStatus("ws", started.archiveId), /gone/);
  await delay(20);
  assert.ok(!existsSync(file));
});

test("files of an earlier Worker process are swept at first use", async (t) => {
  const { workspace } = fixture(t);
  mkdirSync(archiveFolder(), { recursive: true });
  const stale = join(archiveFolder(), `arc_${"a".repeat(32)}.zip`);
  writeFileSync(stale, "old");
  await resetWorkspaceArchives();
  write(join(workspace, "d", "a.txt"), "a");
  const started = await startWorkspaceArchive(workspace, "ws", "d");
  await finished("ws", started.archiveId);
  assert.ok(!existsSync(stale));
});
