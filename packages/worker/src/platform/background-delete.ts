// Large deletions off the request path. A tree is renamed into a trash
// folder on the same filesystem (atomic: it is gone from its place at once)
// and deleted there in the background, a couple of filesystem calls at a
// time. fs.rm({ recursive }) instead starts a call for every entry of a
// folder at once; a checkout of a few hundred thousand files then fills
// libuv's thread pool for minutes, and every other file read, write, stat
// or mkdir of the worker waits behind it. A trash a stopped worker left is
// deleted the next time the deleter resumes.

import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  opendir,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { addSlowOpAmbient, outsideOps, waitingOn } from "./slow-ops.js";
import { errorMessage } from "./utils.js";

export interface BackgroundDeleterOptions {
  /** The trash folder; on the filesystem of what it takes. */
  trash: string;
  /** Filesystem calls one delete keeps in flight at most. */
  concurrency?: number;
  log?: (line: string) => void;
  /** Awaited between chunks of a delete (tests hold a delete there). */
  betweenChunks?: () => Promise<void>;
}

const defaultConcurrency = 2;
/** Entries removed between two betweenChunks calls. */
const chunkEntries = 256;
/** A finished delete is logged from this many entries or this long on. */
const loggedEntries = 1000;
const loggedMs = 1000;
/** Passes over a folder whose listing skipped entries removed meanwhile. */
const maxPasses = 16;

let deletesRunning = 0;
addSlowOpAmbient(() =>
  deletesRunning
    ? `${deletesRunning} background delete${deletesRunning > 1 ? "s" : ""} running`
    : undefined,
);

/** Trees being deleted in the background now, by every deleter. */
export function backgroundDeletesRunning(): number {
  return deletesRunning;
}

export class BackgroundDeleter {
  private draining?: Promise<void>;
  private again = false;
  /** How the log names a trash entry, by its name there. */
  private readonly labels = new Map<string, string>();

  constructor(private readonly options: BackgroundDeleterOptions) {}

  get trash(): string {
    return this.options.trash;
  }

  /**
   * Takes path out of its place and deletes it in the background: once this
   * resolves, path no longer exists. Where it cannot be moved into the
   * trash (another filesystem), it is deleted in place first. Resolves
   * false when nothing was there.
   */
  async discard(path: string, label: string = path): Promise<boolean> {
    if (!(await lstat(path).catch(missing))) return false;
    const name = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    try {
      await mkdir(this.options.trash, { recursive: true, mode: 0o700 });
      await rename(path, join(this.options.trash, name));
    } catch (error) {
      if (code(error) === "ENOENT" && !(await lstat(path).catch(missing)))
        return false;
      await waitingOn("filesystem delete", () =>
        removeTree(path, this.removeOptions()),
      );
      return true;
    }
    this.labels.set(name, label);
    void this.resume();
    return true;
  }

  /** Deletes what the trash holds; settles once it is empty. */
  resume(): Promise<void> {
    this.again = true;
    this.draining ??= outsideOps(() => this.drain());
    return this.draining;
  }

  /** Settles once no delete runs. */
  idle(): Promise<void> {
    return this.draining ?? Promise.resolve();
  }

  private async drain(): Promise<void> {
    try {
      while (this.again) {
        this.again = false;
        const names = await readdir(this.options.trash).catch(
          () => [] as string[],
        );
        for (const name of names) await this.remove(name);
      }
    } finally {
      // No await between the last check of again and here: a discard that
      // comes after starts a new drain.
      this.draining = undefined;
    }
  }

  private async remove(name: string): Promise<void> {
    const label = this.labels.get(name) ?? `leftover trash ${name}`;
    const started = Date.now();
    const log = this.options.log ?? console.log;
    deletesRunning++;
    try {
      const entries = await removeTree(
        join(this.options.trash, name),
        this.removeOptions(),
      );
      const elapsed = Date.now() - started;
      if (entries >= loggedEntries || elapsed >= loggedMs)
        log(
          `${new Date().toISOString()} Deleted ${label} in the background: ${entries} entries in ${(elapsed / 1000).toFixed(1)}s.`,
        );
    } catch (error) {
      log(
        `${new Date().toISOString()} Could not delete ${label} in the background (${join(this.options.trash, name)} stays for the next try): ${errorMessage(error)}`,
      );
    } finally {
      deletesRunning--;
      this.labels.delete(name);
    }
  }

  private removeOptions(): RemoveOptions {
    return {
      concurrency: Math.max(1, this.options.concurrency ?? defaultConcurrency),
      betweenChunks: this.options.betweenChunks,
    };
  }
}

interface RemoveOptions {
  concurrency: number;
  betweenChunks?: () => Promise<void>;
}

/**
 * Removes path and everything below it, with at most concurrency calls
 * removing entries at once and links never followed. Answers how many
 * entries went.
 */
export async function removeTree(
  path: string,
  options: RemoveOptions = { concurrency: defaultConcurrency },
): Promise<number> {
  let removed = 0;
  let sinceChunk = 0;
  const counted = async (): Promise<void> => {
    removed++;
    if (++sinceChunk < chunkEntries) return;
    sinceChunk = 0;
    await options.betweenChunks?.();
  };
  const folder = async (dir: string): Promise<void> => {
    for (let pass = 1; ; pass++) {
      const handle = await opendir(dir, { bufferSize: 64 }).catch(missing);
      if (!handle) return;
      let seen = 0;
      let batch: Promise<void>[] = [];
      for await (const entry of handle) {
        seen++;
        const child = join(dir, entry.name);
        if (await isFolder(entry, child)) {
          await Promise.all(batch);
          batch = [];
          await folder(child);
          continue;
        }
        batch.push(
          writable(() => unlink(child), dir, child).then(
            counted,
            ignoreMissing,
          ),
        );
        if (batch.length >= options.concurrency) {
          await Promise.all(batch);
          batch = [];
        }
      }
      await Promise.all(batch);
      try {
        await writable(() => rmdir(dir), join(dir, ".."), dir);
        await counted();
        return;
      } catch (error) {
        if (code(error) === "ENOENT") return;
        // Listing a folder while removing from it may skip entries (APFS).
        const again = code(error) === "ENOTEMPTY" || code(error) === "EEXIST";
        if (!again || seen === 0 || pass >= maxPasses) throw error;
      }
    }
  };
  const info = await lstat(path).catch(missing);
  if (!info) return 0;
  if (info.isDirectory()) await folder(path);
  else
    await writable(() => unlink(path), join(path, ".."), path).then(
      counted,
      ignoreMissing,
    );
  return removed;
}

/** A folder entry that is a real folder (a link to one is not). */
async function isFolder(entry: Dirent, path: string): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (
    entry.isFile() ||
    entry.isSymbolicLink() ||
    entry.isFIFO() ||
    entry.isSocket() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice()
  )
    return false;
  // The filesystem did not say (no d_type): ask.
  return (await lstat(path).catch(missing))?.isDirectory() ?? false;
}

/**
 * Runs a removal; refused for permissions (a read-only folder such as Go's
 * module cache, a read-only file on Windows), makes the folder and the
 * entry writable and tries once more.
 */
async function writable(
  remove: () => Promise<void>,
  parent: string,
  self: string,
): Promise<void> {
  try {
    await remove();
  } catch (error) {
    if (code(error) !== "EACCES" && code(error) !== "EPERM") throw error;
    await chmod(parent, 0o700).catch(() => undefined);
    await chmod(self, 0o700).catch(() => undefined);
    await remove();
  }
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function missing(error: unknown): undefined {
  if (code(error) === "ENOENT") return undefined;
  throw error;
}

function ignoreMissing(error: unknown): void {
  if (code(error) !== "ENOENT") throw error;
}
