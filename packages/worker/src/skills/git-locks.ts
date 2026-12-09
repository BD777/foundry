// Stale git lock files in the Worker's own repository caches. A git command
// that dies holding a lock (a killed Worker, a sleeping laptop) leaves it
// behind, and every later fetch then fails with "Unable to create
// '….lock': File exists" until someone removes it (DEV-399, 2026-12-09: a
// shallow.lock 26 days old on the macbook).
import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * A lock this old cannot belong to a Worker git command: each is killed
 * after five minutes (skill-repository-fetch.ts, commandTimeoutMs).
 */
export const staleGitLockMs = 10 * 60_000;

/** The lock files git takes in a repository's .git folder. */
const topLocks = [
  "shallow.lock",
  "index.lock",
  "HEAD.lock",
  "config.lock",
  "packed-refs.lock",
  "FETCH_HEAD.lock",
  "ORIG_HEAD.lock",
];

/** Whether a "File exists" failure names a lock git could not take. */
export function lockedRepositoryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Unable to create '[^']+\.lock': File exists/.test(message);
}

function refLocks(dir: string, depth = 0): string[] {
  if (depth > 6 || !existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...refLocks(path, depth + 1));
    else if (entry.name.endsWith(".lock")) found.push(path);
  }
  return found;
}

/** The lock files present in repository's .git folder. */
export function gitLocks(repository: string): string[] {
  const gitDir = join(repository, ".git");
  return [
    ...topLocks.map((name) => join(gitDir, name)).filter((path) => existsSync(path)),
    ...refLocks(join(gitDir, "refs")),
  ];
}

/**
 * The folder's real path, as /proc and lsof name folders (without
 * symlinks); for one that does not exist, its nearest existing parent's
 * real path with the rest.
 */
function real(path: string): string {
  let head = resolve(path);
  let rest = "";
  for (;;) {
    try {
      return join(realpathSync(head), rest);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      rest = join(basename(head), rest);
      head = parent;
    }
  }
}

function inside(path: string, repository: string): boolean {
  const root = real(repository);
  const candidate = real(path);
  return candidate === root || candidate.startsWith(root + sep);
}

/**
 * Whether a git command line names repository as the one it works in:
 * `-C <dir>`, `--git-dir[=]<dir>` or `--work-tree[=]<dir>` (the Worker and
 * other tools run git that way, from another folder).
 */
export function argvNamesRepository(args: string[], repository: string): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    for (const flag of ["--git-dir", "--work-tree"]) {
      if (arg.startsWith(`${flag}=`) && inside(arg.slice(flag.length + 1), repository)) return true;
      if (arg === flag && inside(args[index + 1] ?? "", repository)) return true;
    }
    if (arg === "-C" && inside(args[index + 1] ?? "", repository)) return true;
  }
  return false;
}

function runQuiet(command: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0 || code === 1
        ? done(Buffer.concat(out).toString("utf8"))
        : fail(new Error(`${command} exited with ${code}`)),
    );
  });
}

/**
 * Whether a git process works in repository now: its current folder is in
 * it, or its command line names it (argvNamesRepository). Where that cannot
 * be told, it answers true: a lock is then never removed.
 */
export async function liveGitIn(repository: string): Promise<boolean> {
  try {
    if (process.platform === "linux") {
      for (const pid of readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        let name: string;
        let cwd: string;
        let args: string[];
        try {
          name = readFileSync(join("/proc", pid, "comm"), "utf8").trim();
          if (name !== "git" && !name.startsWith("git-")) continue;
          cwd = readlinkSync(join("/proc", pid, "cwd"));
          args = readFileSync(join("/proc", pid, "cmdline"), "utf8").split("\0");
        } catch {
          continue;
        }
        if (inside(cwd, repository) || argvNamesRepository(args, repository)) return true;
      }
      return false;
    }
    if (process.platform === "darwin") {
      // lsof answers 1 when nothing matches.
      const listed = await runQuiet("lsof", ["-a", "-c", "git", "-d", "cwd", "-Fn"]);
      if (
        listed
          .split("\n")
          .some((line) => line.startsWith("n") && inside(line.slice(1), repository))
      )
        return true;
      // Command lines split on spaces: a repository path with a space in it
      // is only seen through the process's folder.
      const commands = await runQuiet("ps", ["-axo", "comm=,args="]);
      return commands.split("\n").some((line) => {
        const [command, ...args] = line.trim().split(/\s+/);
        return /(^|\/)git(-[\w-]+)?$/.test(command ?? "") && argvNamesRepository(args, repository);
      });
    }
  } catch {
    return true;
  }
  return true;
}

export type StaleLockOptions = {
  now?: number;
  staleMs?: number;
  live?: (repository: string) => Promise<boolean>;
  log?: (line: string) => void;
};

/**
 * Removes repository's lock files older than staleMs when no git process
 * works in it, logging each; answers the ones removed.
 */
export async function clearStaleGitLocks(
  repository: string,
  options: StaleLockOptions = {},
): Promise<string[]> {
  const locks = gitLocks(repository);
  if (!locks.length) return [];
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? staleGitLockMs;
  const stale = locks.filter((path) => {
    try {
      return now - statSync(path).mtimeMs >= staleMs;
    } catch {
      return false;
    }
  });
  if (!stale.length) return [];
  if (await (options.live ?? liveGitIn)(repository)) return [];
  const log = options.log ?? ((line: string) => console.error(line));
  const removed: string[] = [];
  for (const path of stale) {
    const age = Math.round((now - statSync(path).mtimeMs) / 60_000);
    rmSync(path, { force: true });
    removed.push(path);
    log(`Removed a stale git lock ${path} (${age} min old, no git process in the repository)`);
  }
  return removed;
}
