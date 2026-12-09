/**
 * A zip of a workspace folder, built on the device into a temporary file and
 * then read with the file download chunks (file-downloads.ts), so neither the
 * Worker nor the Server holds the archive in memory.
 *
 * What goes in follows the tree's sandbox: the folder must resolve inside the
 * workspace; `.git` and `.DS_Store` are left out at any depth; a link is
 * followed only when its target is inside the workspace (so links Foundry
 * made to managed skills, whose targets are outside, are left out); folders
 * reached again through their own descendants are not entered twice; devices,
 * pipes and sockets are left out. Files that cannot be read count as
 * `skipped`.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  FileDownloadRequest,
  WorkspaceArchiveCode,
  WorkspaceArchiveReply,
  WorkspaceArchiveState,
} from "@bd777/foundry-protocol";
import { ZipFile } from "yazl";
import { foundryStatePath } from "../../platform/state-root.js";
import { within } from "../../platform/paths.js";
import { errorMessage } from "../../platform/utils.js";
import {
  maxFileDownloadBytes,
  readFileDownloadChunk,
} from "./file-downloads.js";
import { workspaceRealPath } from "./workspace-files.js";

/** The zip's size: a sanity cap on the device's temporary disk, 2 GiB. */
export const archiveMaxBytes = maxFileDownloadBytes;
export const archiveMaxFiles = 20_000;
/** The folder's files together: bounds the work and the disk it can take. */
export const archiveMaxSourceBytes = 2 * 1024 * 1024 * 1024;
/** Free space to keep on the temporary disk beyond the archive itself. */
export const archiveSpaceMarginBytes = 512 * 1024 * 1024;
export const archiveRetentionMs = 10 * 60_000;
const maxRunningJobs = 2;
const maxRetainedJobsPerWorkspace = 4;

export interface ArchiveLimits {
  maxBytes: number;
  maxFiles: number;
  maxSourceBytes: number;
  /** Free space kept beyond the archive (tests lower it). */
  spaceMarginBytes: number;
}

export interface ArchiveOptions {
  limits?: Partial<ArchiveLimits>;
  retentionMs?: number;
  /** Awaited before each file is added; lets a test hold a job mid-way. */
  beforeEntry?: (path: string) => Promise<void>;
  /** Free bytes on the disk of `folder` (default: statfs). */
  freeBytes?: (folder: string) => Promise<number>;
}

export class ArchiveError extends Error {
  constructor(
    readonly code: WorkspaceArchiveCode,
    message: string,
  ) {
    super(message);
  }
}

interface ArchiveJob {
  id: string;
  workspaceId: string;
  name: string;
  file: string;
  state: WorkspaceArchiveState;
  files: number;
  bytes: number;
  skipped: number;
  /** What the scan before the zip found; unset until it is done. */
  totalFiles?: number;
  totalBytes?: number;
  archiveBytes?: number;
  code?: WorkspaceArchiveCode;
  error?: string;
  finishedAt?: number;
  retentionMs: number;
  expiry?: ReturnType<typeof setTimeout>;
  abort: AbortController;
  done: Promise<void>;
}

const jobs = new Map<string, ArchiveJob>();
let swept: Promise<void> | undefined;

const archiveIdPattern = /^arc_[0-9a-f]{32}$/;

function archiveFolder(): string {
  return foundryStatePath("tmp", "archives");
}

/** Files of an earlier Worker process belong to no job: removed at first use. */
function sweepStale(): Promise<void> {
  swept ??= (async () => {
    await rm(archiveFolder(), { recursive: true, force: true });
    await mkdir(archiveFolder(), { recursive: true });
  })();
  return swept;
}

function snapshot(job: ArchiveJob): WorkspaceArchiveReply {
  return {
    workspaceId: job.workspaceId,
    archiveId: job.id,
    state: job.state,
    name: job.name,
    files: job.files,
    bytes: job.bytes,
    ...(job.archiveBytes !== undefined
      ? { archiveBytes: job.archiveBytes }
      : {}),
    ...(job.totalFiles !== undefined
      ? { totalFiles: job.totalFiles, totalBytes: job.totalBytes }
      : {}),
    ...(job.skipped > 0 ? { skipped: job.skipped } : {}),
    ...(job.code ? { code: job.code } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

function findJob(
  workspaceId: string,
  archiveId: string | undefined,
): ArchiveJob {
  const job =
    archiveId && archiveIdPattern.test(archiveId)
      ? jobs.get(archiveId)
      : undefined;
  if (!job || job.workspaceId !== workspaceId)
    throw new ArchiveError("not_found", "The archive is gone; start it again.");
  return job;
}

function forget(job: ArchiveJob): Promise<void> {
  clearTimeout(job.expiry);
  jobs.delete(job.id);
  return rm(job.file, { force: true }).catch((error: unknown) =>
    console.error(
      `workspace archive: could not remove ${job.file}: ${errorMessage(error)}`,
    ),
  );
}

function scheduleExpiry(job: ArchiveJob): void {
  clearTimeout(job.expiry);
  job.expiry = setTimeout(() => void forget(job), job.retentionMs);
  job.expiry.unref();
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3)
    return `${Number((bytes / 1024 ** 3).toFixed(1))} GiB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} bytes`;
}

/**
 * Starts the zip of `path` (a folder below the workspace; empty for the
 * workspace itself) and answers at once; the build runs on.
 */
export async function startWorkspaceArchive(
  workspacePath: string,
  workspaceId: string,
  path: string,
  options: ArchiveOptions = {},
): Promise<WorkspaceArchiveReply> {
  const limits: ArchiveLimits = {
    maxBytes: archiveMaxBytes,
    maxFiles: archiveMaxFiles,
    maxSourceBytes: archiveMaxSourceBytes,
    spaceMarginBytes: archiveSpaceMarginBytes,
    ...options.limits,
  };
  const folder = path.trim() === "." ? "" : path.trim();
  let root: string;
  let target: string;
  try {
    const real = workspaceRealPath(
      workspacePath,
      folder,
      "requested folder is outside the workspace",
    );
    if (real.foundryManaged)
      throw new Error("Folders Foundry manages are not archived");
    if (relative(real.root, real.target).split(sep).includes(".git"))
      throw new Error("Git internals are not readable through Foundry");
    if (!(await stat(real.target)).isDirectory())
      throw new Error("requested path is not a folder");
    ({ root, target } = real);
  } catch (error) {
    throw new ArchiveError("not_found", errorMessage(error));
  }
  await sweepStale();
  const finished = [...jobs.values()]
    .filter((job) => job.workspaceId === workspaceId && job.state !== "running")
    .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  await Promise.all(
    finished
      .slice(
        0,
        Math.max(0, finished.length - (maxRetainedJobsPerWorkspace - 1)),
      )
      .map(forget),
  );

  // No await between this check and the job's registration.
  const running = [...jobs.values()].filter((job) => job.state === "running");
  if (running.length >= maxRunningJobs)
    throw new ArchiveError(
      "busy",
      "Two archives are already being built on this device; try again shortly.",
    );

  const folderName = folder ? basename(folder) : "workspace";
  const id = `arc_${randomBytes(16).toString("hex")}`;
  const job: ArchiveJob = {
    id,
    workspaceId,
    name: `${folderName}.zip`,
    file: join(archiveFolder(), `${id}.zip`),
    state: "running",
    files: 0,
    bytes: 0,
    skipped: 0,
    retentionMs: options.retentionMs ?? archiveRetentionMs,
    abort: new AbortController(),
    done: Promise.resolve(),
  };
  jobs.set(id, job);
  job.done = build(job, root, target, folderName, limits, options)
    .catch(async (error: unknown) => {
      if (job.state !== "running") return;
      const archiveError =
        error instanceof ArchiveError
          ? error
          : job.abort.signal.aborted
            ? new ArchiveError("cancelled", "The archive was cancelled.")
            : new ArchiveError("error", errorMessage(error));
      // The file goes before the state says so: a failed job leaves none.
      await rm(job.file, { force: true });
      job.state = archiveError.code === "cancelled" ? "cancelled" : "failed";
      job.code = archiveError.code;
      job.error = archiveError.message;
    })
    .finally(() => {
      job.finishedAt = Date.now();
      if (jobs.get(id) === job) scheduleExpiry(job);
    });
  return snapshot(job);
}

export function workspaceArchiveStatus(
  workspaceId: string,
  archiveId: string | undefined,
): WorkspaceArchiveReply {
  return snapshot(findJob(workspaceId, archiveId));
}

/** Stops a running build and removes the temporary file, finished or not. */
export async function cancelWorkspaceArchive(
  workspaceId: string,
  archiveId: string | undefined,
): Promise<WorkspaceArchiveReply> {
  const job = findJob(workspaceId, archiveId);
  if (job.state === "running") {
    job.abort.abort();
    await job.done;
  }
  const reply = snapshot({
    ...job,
    state: "cancelled",
    code: "cancelled",
    archiveBytes: undefined,
    error: "The archive was cancelled.",
  });
  await forget(job);
  return reply;
}

/** One chunk of a finished archive, for read_file with `archiveId`. */
export function readWorkspaceArchiveDownload(
  workspaceId: string,
  archiveId: string | undefined,
  path: string,
  download: FileDownloadRequest,
) {
  const job = findJob(workspaceId, archiveId);
  if (job.state !== "ready")
    throw new ArchiveError("not_found", "The archive is not ready.");
  // A download in progress keeps its archive.
  scheduleExpiry(job);
  return {
    workspaceId,
    path,
    downloadChunk: readFileDownloadChunk(job.file, download),
  };
}

/** Test seam: forgets every job and the first-use sweep. */
export async function resetWorkspaceArchives(): Promise<void> {
  for (const job of [...jobs.values()]) {
    job.abort.abort();
    await job.done;
    await forget(job);
  }
  swept = undefined;
}

type ArchiveItem =
  | {
      kind: "file";
      path: string;
      entryName: string;
      size: number;
      mtimeMs: number;
      mode: number;
    }
  | { kind: "emptyFolder"; entryName: string };

/**
 * The folder's entries under the sandbox rules above, in name order: files
 * (stat only; nothing is read) and folders that hold no file.
 */
async function* walkFolder(
  root: string,
  folder: string,
  folderName: string,
  signal: AbortSignal,
): AsyncGenerator<ArchiveItem> {
  const ancestors = new Set<string>([folder]);
  async function* walk(
    directory: string,
    entryPrefix: string,
  ): AsyncGenerator<ArchiveItem, number> {
    signal.throwIfAborted();
    const names = (await readdir(directory)).filter(
      (name) => name !== ".git" && name !== ".DS_Store",
    );
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let files = 0;
    for (const name of names) {
      signal.throwIfAborted();
      const path = join(directory, name);
      const entryName = `${entryPrefix}/${name}`;
      let info = await lstat(path).catch(() => undefined);
      if (!info) continue;
      let real = path;
      if (info.isSymbolicLink()) {
        const target = await realpath(path).catch(() => undefined);
        if (
          !target ||
          !within(root, target) ||
          relative(root, target).split(sep).includes(".git")
        )
          continue;
        real = target;
        info = await stat(real).catch(() => undefined);
        if (!info) continue;
      }
      if (info.isDirectory()) {
        if (ancestors.has(real)) continue;
        ancestors.add(real);
        try {
          files += yield* walk(real, entryName);
        } finally {
          ancestors.delete(real);
        }
      } else if (info.isFile()) {
        files += 1;
        yield {
          kind: "file",
          path: real,
          entryName,
          size: info.size,
          mtimeMs: info.mtimeMs,
          mode: info.mode,
        };
      }
    }
    if (files === 0)
      yield { kind: "emptyFolder", entryName: `${entryPrefix}/` };
    return files;
  }
  yield* walk(folder, folderName);
}

async function defaultFreeBytes(folder: string): Promise<number> {
  const space = await statfs(folder);
  return space.bavail * space.bsize;
}

/**
 * What the folder holds, before anything is written: refused here (no
 * temporary file yet) when it is over a limit or the disk could not take it.
 */
async function scanFolder(
  job: ArchiveJob,
  root: string,
  folder: string,
  folderName: string,
  limits: ArchiveLimits,
  options: ArchiveOptions,
): Promise<void> {
  let files = 0;
  let bytes = 0;
  for await (const item of walkFolder(
    root,
    folder,
    folderName,
    job.abort.signal,
  )) {
    if (item.kind !== "file") continue;
    files += 1;
    bytes += item.size;
    if (files > limits.maxFiles)
      throw new ArchiveError(
        "too_many_files",
        `The folder holds at least ${files} files (and ${formatSize(bytes)} so far); the limit is ${limits.maxFiles} files. Download a smaller folder.`,
      );
    if (bytes > limits.maxSourceBytes)
      throw new ArchiveError(
        "too_large",
        `The folder holds at least ${formatSize(bytes)} in ${files} files; the limit is ${formatSize(limits.maxSourceBytes)}. Download a smaller folder.`,
      );
  }
  const needed = Math.min(bytes, limits.maxBytes) + limits.spaceMarginBytes;
  const free = await (options.freeBytes ?? defaultFreeBytes)(archiveFolder());
  if (free < needed)
    throw new ArchiveError(
      "no_space",
      `This device does not have the disk space to zip the folder (${formatSize(bytes)} in ${files} files): ${formatSize(free)} free, ${formatSize(needed)} needed.`,
    );
  job.totalFiles = files;
  job.totalBytes = bytes;
}

async function build(
  job: ArchiveJob,
  root: string,
  folder: string,
  folderName: string,
  limits: ArchiveLimits,
  options: ArchiveOptions,
): Promise<void> {
  const { signal } = job.abort;
  await scanFolder(job, root, folder, folderName, limits, options);
  const zip = new ZipFile();
  // yazl's output is a PassThrough; destroying it ends the pipeline below.
  const output = zip.outputStream as Readable;
  zip.on("error", (error: unknown) =>
    output.destroy(error instanceof Error ? error : new Error(String(error))),
  );
  let written = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > limits.maxBytes)
        callback(
          new ArchiveError(
            "too_large",
            `The archive would exceed ${formatSize(limits.maxBytes)}; download a smaller folder.`,
          ),
        );
      else callback(null, chunk);
    },
  });
  const piped = pipeline(output, counter, createWriteStream(job.file), {
    signal,
  });
  // Entries wait on the pipeline too, so its failure ends the walk at once.
  piped.catch(() => undefined);

  const addFile = async (item: Extract<ArchiveItem, { kind: "file" }>) => {
    await options.beforeEntry?.(item.entryName);
    signal.throwIfAborted();
    let handle;
    try {
      handle = await open(item.path, "r");
    } catch {
      job.skipped += 1;
      return;
    }
    const input = handle.createReadStream();
    const closed = new Promise<void>((resolve, reject) => {
      input.once("close", resolve);
      input.once("error", reject);
    });
    try {
      zip.addReadStream(input, item.entryName, {
        mtime: new Date(item.mtimeMs),
        mode: item.mode,
      });
      job.files += 1;
      // One file at a time keeps yazl's queue, and open files, at one.
      await Promise.race([closed, piped.then(() => closed)]);
      job.bytes += input.bytesRead;
    } catch (error) {
      input.destroy();
      throw error;
    }
  };

  try {
    for await (const item of walkFolder(root, folder, folderName, signal)) {
      if (item.kind === "file") await addFile(item);
      else zip.addEmptyDirectory(item.entryName);
    }
    zip.end();
    await piped;
  } catch (error) {
    output.destroy();
    throw error;
  }
  job.archiveBytes = (await stat(job.file)).size;
  job.state = "ready";
}
