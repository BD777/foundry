// Bounds the compute runner's shared Go build cache (`.cache/go-build` under the scratch
// root). Run on the runner by scripts/lib/remote-compute.sh before a job builds.
//
// Go's own cache trim only drops entries unused for 5 days, which never frees a disk that
// fills within hours. This evicts least-recently-used entries (by mtime: Go refreshes an
// entry's mtime when it reuses it, at most hourly) until the cache is under a size cap and
// the disk has its free-space reserve. A missing entry is a cache miss for Go, not an
// error, so eviction is always safe between builds. While another job slot is live, entries
// that job may still read by path (compile/link steps open an entry's file after Go
// resolved it) are kept: Go refreshes an entry's mtime when it reuses one older than an
// hour, so a job that started at S can only depend on entries with mtime >= S - 1 h.
// Entries older than that go; --live-floor-min caps how long the kept window may grow.
//
// Usage: node runner-trim.mjs [--root .] [--own-job jobs/<id>] [--max-gib 6]
//          [--low-free-gib 15] [--live-floor-min 120] [--dry-run]
// Prints one summary line (JSON).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const GIB = 1024 ** 3;
const ENTRY_FILE = /^[0-9a-f]{64}-[ad]$/;
const SHARD_DIR = /^[0-9a-f]{2}$/;

export function parseArgs(argv) {
  const options = {
    root: ".",
    ownJob: "",
    maxGib: 6,
    lowFreeGib: 15,
    liveFloorMin: 120,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--root") options.root = value();
    else if (flag === "--own-job") options.ownJob = value();
    else if (flag === "--max-gib") options.maxGib = Number(value());
    else if (flag === "--low-free-gib") options.lowFreeGib = Number(value());
    else if (flag === "--live-floor-min")
      options.liveFloorMin = Number(value());
    else if (flag === "--dry-run") options.dryRun = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  for (const key of ["maxGib", "lowFreeGib", "liveFloorMin"])
    if (!Number.isFinite(options[key]) || options[key] < 0)
      throw new Error(`--${key} must be a non-negative number`);
  return options;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const GO_MTIME_REFRESH_MS = 60 * 60_000;
const SAFETY_MS = 5 * 60_000;

/** Start time (ms) of the oldest job slot, other than ownJob's, whose owner is running. */
export function oldestLiveOtherSlotStart(root, ownJob) {
  const slots = path.join(root, ".slots");
  if (!existsSync(slots)) return undefined;
  let oldest;
  for (const name of readdirSync(slots)) {
    const dir = path.join(slots, name);
    try {
      const pid = Number(readFileSync(path.join(dir, "pid"), "utf8").trim());
      const jobFile = path.join(dir, "job");
      const job = readFileSync(jobFile, "utf8").trim();
      if (job !== ownJob && Number.isInteger(pid) && pid > 0 && alive(pid)) {
        const started = statSync(jobFile).mtimeMs;
        if (oldest === undefined || started < oldest) oldest = started;
      }
    } catch {
      // A slot being created or torn down has no readable pid/job yet.
    }
  }
  return oldest;
}

export function goCacheEntries(cacheDir) {
  const entries = [];
  if (!existsSync(cacheDir)) return entries;
  for (const shard of readdirSync(cacheDir)) {
    if (!SHARD_DIR.test(shard)) continue;
    const shardDir = path.join(cacheDir, shard);
    for (const name of readdirSync(shardDir)) {
      if (!ENTRY_FILE.test(name)) continue;
      const file = path.join(shardDir, name);
      try {
        const info = statSync(file);
        if (info.isFile())
          entries.push({ file, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // Removed by a concurrent Go trim.
      }
    }
  }
  return entries;
}

function freeBytes(dir) {
  const fs = statfsSync(dir);
  return fs.bavail * fs.bsize;
}

export function trim(options, now = Date.now()) {
  const root = path.resolve(options.root);
  const cacheDir = path.join(root, ".cache", "go-build");
  const lockDir = path.join(root, "cache", ".trim-lock");
  mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    mkdirSync(lockDir);
  } catch {
    const age = now - statSync(lockDir).mtimeMs;
    if (age < 10 * 60_000) return { skipped: "another trim is running" };
    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir);
  }
  try {
    const entries = goCacheEntries(cacheDir);
    const total = entries.reduce((sum, e) => sum + e.size, 0);
    const freeBefore = freeBytes(root);
    const maxBytes = options.maxGib * GIB;
    const lowFreeBytes = options.lowFreeGib * GIB;
    let wanted = Math.max(0, total - maxBytes);
    if (freeBefore < lowFreeBytes)
      wanted = Math.max(wanted, lowFreeBytes - freeBefore);
    wanted = Math.min(wanted, total);
    const summary = {
      entries: entries.length,
      cacheBytesBefore: total,
      freeBytesBefore: freeBefore,
      wantedBytes: wanted,
      freedBytes: 0,
      removed: 0,
      keptByLiveFloor: 0,
      dryRun: options.dryRun,
    };
    if (wanted > 0) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let floorMs = 0;
      for (const [i, entry] of entries.entries()) {
        if (summary.freedBytes >= wanted) break;
        // Another job may start building while this runs: look again regularly.
        if (i % 500 === 0) {
          const started = oldestLiveOtherSlotStart(root, options.ownJob);
          floorMs =
            started === undefined
              ? 0
              : Math.min(
                  options.liveFloorMin * 60_000,
                  now - started + GO_MTIME_REFRESH_MS + SAFETY_MS,
                );
        }
        if (entry.mtimeMs > now - floorMs) {
          summary.keptByLiveFloor = entries.length - i;
          break;
        }
        if (!options.dryRun) {
          try {
            unlinkSync(entry.file);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            continue;
          }
        }
        summary.freedBytes += entry.size;
        summary.removed++;
      }
    }
    summary.cacheBytesAfter = total - summary.freedBytes;
    summary.freeBytesAfter = options.dryRun ? freeBefore : freeBytes(root);
    return summary;
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

if (
  import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href
) {
  try {
    console.log(
      `runner-trim ${JSON.stringify(trim(parseArgs(process.argv.slice(2))))}`,
    );
  } catch (error) {
    console.error(`runner-trim: ${error.message}`);
    process.exit(1);
  }
}
