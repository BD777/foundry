import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { chmod, link, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { windowsPrivateAclInvocation } from "./windows.js";

const privateDirectoryMode = 0o700;
const privateFileMode = 0o600;

type AclKind = "file" | "directory";
type AclRunner = (path: string, kind: AclKind) => void;
type FileIdentity = Pick<BigIntStats, "dev" | "ino">;

function applyWindowsAcl(path: string, kind: AclKind): void {
  const { command, args, env } = windowsPrivateAclInvocation(path, kind);
  execFileSync(command, args, {
    env,
    windowsHide: true,
    timeout: 15000,
    stdio: "pipe",
  });
}

let storagePlatform = process.platform;
let runAcl = applyWindowsAcl;
let verifiedDirectories = new Map<string, FileIdentity>();
let verifiedFiles = new Map<string, FileIdentity>();

/** Exercise the Windows storage path against a disposable filesystem in tests. */
export function setStorageAclRunnerForTests(
  platform: NodeJS.Platform,
  run: AclRunner,
): () => void {
  const previous = {
    storagePlatform,
    runAcl,
    verifiedDirectories,
    verifiedFiles,
  };
  storagePlatform = platform;
  runAcl = run;
  verifiedDirectories = new Map();
  verifiedFiles = new Map();
  return () => {
    ({ storagePlatform, runAcl, verifiedDirectories, verifiedFiles } =
      previous);
  };
}

function needsWindowsAcl(mode: number): boolean {
  return storagePlatform === "win32" && (mode & 0o077) === 0;
}

function aclKey(path: string): string {
  return resolve(path).toLowerCase();
}

function objectIdentity(path: string, kind: AclKind): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (!(kind === "directory" ? info.isDirectory() : info.isFile()))
    throw new Error(
      `Cannot restrict ACL on ${path}: expected a regular ${kind}`,
    );
  if (info.ino === 0n)
    throw new Error(`Cannot verify Windows file identity for ${path}`);
  return info;
}

function sameObject(
  previous: FileIdentity | undefined,
  current: FileIdentity,
): boolean {
  return previous?.dev === current.dev && previous.ino === current.ino;
}

function verifyPrivateObject(
  path: string,
  kind: AclKind,
  cache: Map<string, FileIdentity>,
): void {
  const absolute = resolve(path);
  const key = aclKey(absolute);
  const info = objectIdentity(absolute, kind);
  if (sameObject(cache.get(key), info)) return;
  runAcl(absolute, kind);
  if (!sameObject(info, objectIdentity(absolute, kind)))
    throw new Error(
      `Path changed during Windows ACL verification: ${absolute}`,
    );
  cache.set(key, info);
}

/** Prepare a Windows state root before the daemon reads credentials. */
export function ensureWindowsPrivateStorageDirectory(path: string): void {
  mkdirSync(path, { recursive: true });
  verifyPrivateObject(path, "directory", verifiedDirectories);
}

export function hardenPrivateFile(path: string): void {
  const parent = dirname(path);
  if (storagePlatform === "win32") {
    if (existsSync(parent))
      verifyPrivateObject(parent, "directory", verifiedDirectories);
    // Repair explicit grants on older files. Newly written files are already
    // recorded as private with their current file identity.
    if (existsSync(path)) verifyPrivateObject(path, "file", verifiedFiles);
    return;
  }
  if (existsSync(parent)) chmodSync(parent, privateDirectoryMode);
  if (existsSync(path)) chmodSync(path, privateFileMode);
}

function temporaryFile(
  target: string,
  requested: string | undefined,
  privateAcl: boolean,
): { path: string; journalPath?: string } {
  const name = `.${basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const parent = dirname(target);
  const temp = resolve(parent, requested ?? name);
  if (!privateAcl) return { path: temp };
  const tempParent = dirname(temp);
  const parentIdentity = objectIdentity(tempParent, "directory");
  if (sameObject(verifiedDirectories.get(aclKey(tempParent)), parentIdentity))
    return { path: temp };
  // An opted-out parent keeps its ACL. A protected sibling directory supplies
  // the ACL at creation, and the same-volume move preserves it.
  const staging = join(tempParent, ".foundry-private-writes");
  ensureWindowsPrivateStorageDirectory(staging);
  return {
    path: join(staging, name),
    journalPath: requested !== undefined ? temp : undefined,
  };
}

/** The JSON at path; undefined when there is no file. Malformed JSON throws. */
export function readJSONFile<T>(path: string): T | undefined {
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as T)
    : undefined;
}

/** The JSON at path; undefined when it is missing, unreadable or malformed. */
export function tryReadJSONFile<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export interface AtomicWriteOptions {
  /** The file's mode; owner-only by default. */
  mode?: number;
  /** The mode a missing parent folder is created with; owner-only by default. */
  directoryMode?: number;
  /**
   * Brings an existing parent folder to directoryMode too (default). Off for
   * folders written often or not Foundry's own to restrict.
   */
  hardenParent?: boolean;
  /** Flushes the file to disk before it replaces the old one (default). */
  fsync?: boolean;
  /**
   * Also flushes the folder after the rename, so the new name itself
   * survives a crash (records that must not be lost, such as evidence).
   * Windows flushes the file only, as Node cannot open a directory for fsync.
   */
  fsyncDirectory?: boolean;
  /** Creates a missing parent folder (default); off when it must exist. */
  createParent?: boolean;
  /**
   * The temporary file to write first, for callers that journal its name
   * to clean up after a crash; a unique name beside path by default.
   */
  tempPath?: string;
  /** Keeps a file already at path. */
  exclusive?: boolean;
}

export interface CoalescedJSONWriterOptions extends AtomicWriteOptions {
  /** How long changes accumulate before one write (default 50 ms). */
  delayMs?: number;
  /** Reconciles external changes immediately before each snapshot. */
  prepare?: () => void;
  /** Tests may observe or replace the asynchronous atomic write. */
  write?: (
    path: string,
    contents: string,
    options: AtomicWriteOptions,
  ) => Promise<void>;
}

/**
 * Replaces path atomically: readers see the old or the new file, never half
 * of one. The defaults suit Foundry's private state.
 */
export function writeFileAtomic(
  path: string,
  contents: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const {
    mode = privateFileMode,
    directoryMode = privateDirectoryMode,
    hardenParent = true,
    fsync = true,
    createParent = true,
  } = options;
  const parent = dirname(path);
  const created = createParent
    ? mkdirSync(parent, { mode: directoryMode, recursive: true })
    : undefined;
  if (needsWindowsAcl(directoryMode)) {
    if (hardenParent || created)
      verifyPrivateObject(parent, "directory", verifiedDirectories);
  } else if (hardenParent) {
    chmodSync(parent, directoryMode);
  }

  const target = resolve(path);
  const privateAcl = needsWindowsAcl(mode);
  const temp = temporaryFile(target, options.tempPath, privateAcl);
  let tempPath = temp.path;
  let descriptor: number | undefined;
  let ownsTemp = false;
  try {
    descriptor = openSync(tempPath, "wx", mode);
    ownsTemp = true;
    if (temp.journalPath) {
      // The explicit journal name must be exclusive and refer to the same
      // private file (including its ACL) before any bytes are written.
      linkSync(tempPath, temp.journalPath);
      try {
        rmSync(tempPath);
      } catch (error) {
        rmSync(temp.journalPath, { force: true });
        throw error;
      }
      tempPath = temp.journalPath;
    }
    writeFileSync(descriptor, contents);
    if (fsync) fsyncSync(descriptor);
    const identity = privateAcl
      ? fstatSync(descriptor, { bigint: true })
      : undefined;
    closeSync(descriptor);
    descriptor = undefined;
    if (options.exclusive && existsSync(target)) {
      return;
    }
    renameSync(tempPath, target);
    ownsTemp = false;
    if (identity) verifiedFiles.set(aclKey(target), identity);
    else chmodSync(target, mode);
    if (options.fsyncDirectory && storagePlatform !== "win32") {
      descriptor = openSync(parent, "r");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
    }
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
    if (ownsTemp && existsSync(tempPath)) {
      rmSync(tempPath);
    }
  }
}

/**
 * Asynchronous form of writeFileAtomic for hot, recoverable state. The
 * temporary write and sync happen off the event loop; rename remains atomic.
 */
export async function writeFileAtomicAsync(
  path: string,
  contents: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const {
    mode = privateFileMode,
    directoryMode = privateDirectoryMode,
    hardenParent = true,
    fsync = true,
    fsyncDirectory = false,
    createParent = true,
  } = options;
  const parent = dirname(path);
  const created = createParent
    ? await mkdir(parent, { mode: directoryMode, recursive: true })
    : undefined;
  if (needsWindowsAcl(directoryMode)) {
    if (hardenParent || created)
      verifyPrivateObject(parent, "directory", verifiedDirectories);
  } else if (hardenParent) {
    await chmod(parent, directoryMode);
  }

  const target = resolve(path);
  const privateAcl = needsWindowsAcl(mode);
  const temp = temporaryFile(target, options.tempPath, privateAcl);
  let tempPath = temp.path;
  let descriptor: Awaited<ReturnType<typeof open>> | undefined;
  let ownsTemp = false;
  try {
    descriptor = await open(tempPath, "wx", mode);
    ownsTemp = true;
    if (temp.journalPath) {
      await link(tempPath, temp.journalPath);
      try {
        await rm(tempPath);
      } catch (error) {
        await rm(temp.journalPath, { force: true });
        throw error;
      }
      tempPath = temp.journalPath;
    }
    await descriptor.writeFile(contents);
    if (fsync) await descriptor.sync();
    const identity = privateAcl
      ? await descriptor.stat({ bigint: true })
      : undefined;
    await descriptor.close();
    descriptor = undefined;
    if (options.exclusive && existsSync(target)) return;
    await rename(tempPath, target);
    ownsTemp = false;
    if (identity) verifiedFiles.set(aclKey(target), identity);
    else await chmod(target, mode);
    if (fsyncDirectory && storagePlatform !== "win32") {
      descriptor = await open(parent, "r");
      await descriptor.sync();
      await descriptor.close();
      descriptor = undefined;
    }
  } finally {
    if (descriptor) await descriptor.close().catch(() => undefined);
    if (ownsTemp) await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export function writePrivateJSONAtomic(
  path: string,
  value: unknown,
  options?: Omit<AtomicWriteOptions, "mode" | "directoryMode">,
): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

export async function writePrivateJSONAtomicAsync(
  path: string,
  value: unknown,
  options?: Omit<AtomicWriteOptions, "mode" | "directoryMode">,
): Promise<void> {
  await writeFileAtomicAsync(
    path,
    `${JSON.stringify(value, null, 2)}\n`,
    options,
  );
}

/**
 * Coalesces rapid changes into one compact, atomic JSON write. A flush is a
 * barrier: it does not resolve until a snapshot containing every change made
 * before the call is durable.
 */
export class CoalescedJSONWriter<T> {
  private readonly delayMs: number;
  private readonly write: NonNullable<CoalescedJSONWriterOptions["write"]>;
  private readonly waiters = new Set<{
    target: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>();
  private revision = 0;
  private persistedRevision = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private failure?: unknown;

  constructor(
    private readonly path: string,
    private readonly snapshot: () => T,
    private readonly options: CoalescedJSONWriterOptions = {},
  ) {
    this.delayMs = options.delayMs ?? 50;
    this.write = options.write ?? writeFileAtomicAsync;
    process.once("exit", () => {
      try {
        this.flushSync();
      } catch {
        // Exit cannot report a write failure; normal barriers still do.
      }
    });
  }

  /** Marks the snapshot changed and resolves after this revision is durable. */
  change(): Promise<void> {
    this.revision++;
    this.schedule();
    return this.waitFor(this.revision);
  }

  /** Waits for every change made before the call to become durable. */
  flush(): Promise<void> {
    if (!this.timer && this.revision > this.persistedRevision)
      this.ensureRunning();
    return this.waitFor(this.revision);
  }

  /**
   * Last-resort exit path. It writes the newest in-memory snapshot with the
   * same file fsync used by normal atomic writes.
   */
  flushSync(): void {
    if (this.revision <= this.persistedRevision) return;
    this.options.prepare?.();
    writeFileAtomic(
      this.path,
      `${JSON.stringify(this.snapshot())}\n`,
      this.options,
    );
    this.persistedRevision = this.revision;
    this.resolveWaiters(this.revision);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.revision > this.persistedRevision) this.ensureRunning();
    }, this.delayMs);
  }

  private ensureRunning(): void {
    if (this.running) return;
    this.running = this.drain()
      .catch((error: unknown) => {
        this.failure = error;
        this.rejectWaiters(error);
      })
      .finally(() => {
        this.running = undefined;
        if (this.revision > this.persistedRevision && !this.failure)
          this.ensureRunning();
      });
  }

  private async drain(): Promise<void> {
    while (this.revision > this.persistedRevision) {
      const target = this.revision;
      this.options.prepare?.();
      await this.write(
        this.path,
        `${JSON.stringify(this.snapshot())}\n`,
        this.options,
      );
      this.persistedRevision = target;
      this.resolveWaiters(target);
    }
  }

  private waitFor(target: number): Promise<void> {
    if (this.persistedRevision >= target) return Promise.resolve();
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.add({ target, resolve, reject });
    });
  }

  private resolveWaiters(target: number): void {
    for (const waiter of [...this.waiters])
      if (waiter.target <= target) {
        this.waiters.delete(waiter);
        waiter.resolve();
      }
  }

  private rejectWaiters(error: unknown): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.reject(error);
    }
  }
}

/** Alias for writePrivateJSONAtomic — writes owner-only JSON. */
export function writeJSON(path: string, value: unknown): void {
  writePrivateJSONAtomic(path, value);
}

export function writePublicTextIfMissing(
  path: string,
  contents: string,
  directoryMode = 0o755,
): void {
  if (existsSync(path)) {
    return;
  }
  writeFileAtomic(path, contents, {
    directoryMode,
    exclusive: true,
    mode: 0o644,
  });
}
