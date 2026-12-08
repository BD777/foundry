#!/usr/bin/env node
// Fetch one file from a leased compute's scratch folder, many pieces at a time.
// Used by scripts/lib/remote-compute.sh (download); talks to the server's
// /api/mcp like the foundry CLI, with FOUNDRY_SERVER_URL and the lease's
// FOUNDRY_LEASE_TOKEN (or FOUNDRY_SESSION_TOKEN).
//
//   node remote-fetch.mjs <leaseId> <scratch> <path on the device> <local file> [sha256]
//
// A server that cuts tool results to a model's text budget answers only small
// pieces whole; the first piece shows which kind this server is, and the rest
// are fetched in parallel at the size that fits.
//
// A loaded server answers slowly. A piece that times out (or is aborted) is not
// retried as it was: the piece is split in half, the piece size and the number of
// pieces in flight shrink, and they grow back after a run of quick answers.
//
// With the file's sha256, completed pieces are kept on disk (REMOTE_FETCH_CACHE,
// default ~/.cache/foundry-remote-fetch/<sha256>) so a later run of the same fetch
// resumes instead of starting over; the finished file is verified against the sha256.
//
// Environment: REMOTE_FETCH_PARALLEL (pieces in flight, default 12; 2 for 4 MB
// pieces), REMOTE_FETCH_RETRIES (default 6), REMOTE_FETCH_PIECE_TIMEOUT_MS
// (default 120000), REMOTE_FETCH_SHRINK_MS (minimum time between two shrinks,
// default 10000), REMOTE_FETCH_CACHE.
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  ftruncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const [lease, scratch, devicePath, out, expectedSha] = process.argv.slice(2);
const server = process.env.FOUNDRY_SERVER_URL;
const token =
  process.env.FOUNDRY_LEASE_TOKEN || process.env.FOUNDRY_SESSION_TOKEN;
if (!lease || !scratch || !devicePath || !out) {
  console.error(
    "usage: remote-fetch.mjs <leaseId> <scratch> <path> <local file> [sha256]",
  );
  process.exit(2);
}
if (!server || !token) {
  console.error(
    "remote-fetch: needs FOUNDRY_SERVER_URL and FOUNDRY_LEASE_TOKEN",
  );
  process.exit(2);
}
if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) {
  console.error("remote-fetch: the sha256 must be 64 lowercase hex digits");
  process.exit(2);
}
const large = 4 * 1024 * 1024;
const small = 7000;
const probeSizes = [
  large,
  1024 * 1024,
  256 * 1024,
  64 * 1024,
  16 * 1024,
  small,
];
const maxParallel = Number(process.env.REMOTE_FETCH_PARALLEL || 12);
const retries = Number(process.env.REMOTE_FETCH_RETRIES || 6);
const pieceTimeoutMs = Number(
  process.env.REMOTE_FETCH_PIECE_TIMEOUT_MS || 120_000,
);
const shrinkEveryMs = Number(process.env.REMOTE_FETCH_SHRINK_MS || 10_000);
const cacheRoot =
  process.env.REMOTE_FETCH_CACHE ||
  path.join(
    process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
    "foundry-remote-fetch",
  );
const growAfter = 8;
let calls = 0;
let timeouts = 0;

class Cut extends Error {}
class Retryable extends Error {}
class TimedOut extends Error {}

function retryable(message) {
  return /device did not answer a ping|device_error|client_connection|unavailable|temporar|timed? out|ECONNRESET/i.test(
    String(message),
  );
}

/** The request itself ran out of time: our abort signal, or the HTTP client's own timers. */
function timedOut(error) {
  if (error instanceof Retryable || error instanceof Cut) return false;
  return (
    error?.name === "TimeoutError" ||
    error?.name === "AbortError" ||
    /operation was aborted/i.test(String(error?.message)) ||
    /^UND_ERR_.*TIMEOUT/.test(String(error?.cause?.code))
  );
}

async function piece(offset, length) {
  for (let attempt = 1; ; attempt++) {
    try {
      calls++;
      const response = await fetch(new URL("/api/mcp", server), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: calls,
          method: "tools/call",
          params: {
            name: "operate_resource",
            arguments: {
              leaseId: lease,
              op: "get_file",
              args: { scratch, path: devicePath, offset, length },
            },
          },
        }),
        signal: AbortSignal.timeout(pieceTimeoutMs),
      });
      const reply = await response.json();
      if (reply.error) throw new Error(reply.error.message);
      const text = reply.result?.content?.[0]?.text ?? "";
      let outer;
      try {
        outer = JSON.parse(text);
      } catch (error) {
        if (retryable(text) || retryable(error))
          throw new Retryable(text.slice(0, 300));
        throw new Cut("cut");
      }
      const result = outer.results?.[0];
      if (
        (result && !result.ok && retryable(JSON.stringify(result))) ||
        (!result && retryable(JSON.stringify(outer)))
      )
        throw new Retryable(JSON.stringify(result ?? outer).slice(0, 300));
      if (!result?.ok)
        throw new Error(
          `get_file failed: ${result?.errorCode}: ${result?.error}`,
        );
      let file;
      try {
        file = JSON.parse(result.text);
      } catch {
        throw new Cut("cut");
      }
      return { size: file.size, data: Buffer.from(file.data, "base64") };
    } catch (error) {
      // A slow answer is not retried as it was: the caller shrinks the piece.
      if (timedOut(error)) {
        timeouts++;
        throw new TimedOut(String(error?.message ?? error));
      }
      const limit =
        error instanceof Cut || error instanceof Retryable ? retries : 4;
      if (
        error instanceof Cut ||
        /get_file failed|stale_lease/.test(String(error)) ||
        attempt >= limit
      )
        throw error;
      await new Promise((done) => setTimeout(done, 1000 * attempt));
    }
  }
}

/** Completed byte ranges [start, end), kept sorted and merged. */
class Ranges {
  constructor(list = []) {
    this.list = [];
    for (const [start, end] of list) this.add(start, end);
  }
  add(start, end) {
    const merged = [];
    for (const range of [...this.list, [start, end]].sort(
      (a, b) => a[0] - b[0],
    )) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    this.list = merged;
  }
  /** The parts of [0, size) not yet covered. */
  gaps(size) {
    const gaps = [];
    let at = 0;
    for (const [start, end] of this.list) {
      if (start > at) gaps.push([at, Math.min(start, size)]);
      at = Math.max(at, end);
    }
    if (at < size) gaps.push([at, size]);
    return gaps.filter(([start, end]) => end > start);
  }
  total() {
    return this.list.reduce((sum, [start, end]) => sum + end - start, 0);
  }
}

function sha256Of(file) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * The piece size the last fetch settled on after the first probe timed out: starting
 * there saves the 120 s the oversized probe costs. Valid for a day.
 */
const hintFile = path.join(cacheRoot, "piece-size.json");
function readHint() {
  try {
    const hint = JSON.parse(readFileSync(hintFile, "utf8"));
    if (
      Date.now() - hint.at < 24 * 60 * 60_000 &&
      probeSizes.includes(hint.step)
    )
      return hint.step;
  } catch {
    // No hint.
  }
  return undefined;
}
function writeHint(step) {
  try {
    mkdirSync(cacheRoot, { recursive: true });
    writeFileSync(hintFile, JSON.stringify({ step, at: Date.now() }));
  } catch {
    // The hint is an optimisation only.
  }
}

function pruneOldCaches() {
  try {
    for (const name of readdirSync(cacheRoot)) {
      const dir = path.join(cacheRoot, name);
      if (Date.now() - statSync(dir).mtimeMs > 3 * 24 * 60 * 60_000)
        rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // No cache yet.
  }
}

const started = Date.now();
let first;
let step = large;
let slowServer = false;
const hinted = readHint();
for (const size of probeSizes.filter((size) => !hinted || size <= hinted)) {
  try {
    first = await piece(0, size);
    step = size;
    break;
  } catch (error) {
    if (error instanceof TimedOut) slowServer = true;
    // A server that cuts results, or one too slow for this size, gets a smaller one.
    if (!(error instanceof Cut || error instanceof TimedOut) || size === small)
      throw error;
  }
}
if (slowServer) writeHint(step);
const size = first.size;

// Where the bytes go: a resumable cache entry keyed by the artifact's sha256, or the
// output file itself when there is no sha256 to key by.
let dataFile = out;
let stateFile;
let ranges = new Ranges();
if (expectedSha) {
  pruneOldCaches();
  const dir = path.join(cacheRoot, expectedSha);
  mkdirSync(dir, { recursive: true });
  dataFile = path.join(dir, "data");
  stateFile = path.join(dir, "ranges.json");
  try {
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    if (state.size === size && existsSync(dataFile))
      ranges = new Ranges(state.ranges);
  } catch {
    // No usable earlier attempt.
  }
}
const resumedBytes = ranges.total();
const fd = openSync(dataFile, resumedBytes ? "r+" : "w");
ftruncateSync(fd, size);
let lastSaved = 0;
function saveRanges(force = false) {
  if (!stateFile || (!force && Date.now() - lastSaved < 2000)) return;
  lastSaved = Date.now();
  const temp = `${stateFile}.${process.pid}`;
  writeFileSync(temp, JSON.stringify({ size, ranges: ranges.list }));
  renameSync(temp, stateFile);
}
function store(offset, data) {
  writeSync(fd, data, 0, data.length, offset);
  ranges.add(offset, offset + data.length);
  saveRanges();
}
store(0, first.data);

// Pieces in flight and their size follow what the server can answer in time.
const minPiece = Math.min(step, 256 * 1024);
const startParallel =
  step === large || slowServer ? Math.min(2, maxParallel) : maxParallel;
let concurrency = startParallel;
let pieceBytes = step;
let lastShrink = 0;
let quick = 0;
function shrink() {
  quick = 0;
  if (Date.now() - lastShrink < shrinkEveryMs) return;
  lastShrink = Date.now();
  concurrency = Math.max(1, Math.floor(concurrency / 2));
  pieceBytes = Math.max(minPiece, Math.floor(pieceBytes / 2));
  console.error(
    `remote-fetch: the server is slow; ${concurrency} piece(s) in flight, ${Math.round(pieceBytes / 1024)} KiB each`,
  );
}

const queue = [];
if (resumedBytes)
  console.error(
    `remote-fetch: resuming, ${resumedBytes} of ${size} bytes already on disk`,
  );

let failure;
async function drain() {
  await new Promise((finish) => {
    let active = 0;
    const pump = () => {
      while (!failure && active < concurrency && queue.length) {
        const task = queue.shift();
        if (task.length > pieceBytes) {
          queue.unshift(
            { ...task, length: pieceBytes },
            {
              offset: task.offset + pieceBytes,
              length: task.length - pieceBytes,
              attempts: task.attempts,
            },
          );
          continue;
        }
        active++;
        piece(task.offset, task.length)
          .then(
            ({ data }) => {
              store(task.offset, data);
              if (++quick >= growAfter && concurrency < startParallel) {
                concurrency++;
                quick = 0;
              }
            },
            (error) => {
              if (!(error instanceof TimedOut) || failure) {
                failure ??= error;
                return;
              }
              shrink();
              if (task.length > minPiece) {
                // Ask for each half separately: a smaller answer fits the time.
                const half = Math.ceil(task.length / 2);
                queue.unshift(
                  { offset: task.offset, length: half, attempts: 0 },
                  {
                    offset: task.offset + half,
                    length: task.length - half,
                    attempts: 0,
                  },
                );
              } else if (task.attempts + 1 < retries) {
                queue.unshift({ ...task, attempts: task.attempts + 1 });
              } else failure = error;
            },
          )
          .finally(() => {
            active--;
            pump();
          });
      }
      if (!active && (failure || !queue.length)) finish();
    };
    pump();
  });
}
// A piece the server answered short (not at the end of the file) leaves a gap: ask again.
for (let round = 0; round < 5 && !failure; round++) {
  const gaps = ranges.gaps(size);
  if (!gaps.length) break;
  for (const [start, end] of gaps)
    for (let offset = start; offset < end; offset += pieceBytes)
      queue.push({
        offset,
        length: Math.min(pieceBytes, end - offset),
        attempts: 0,
      });
  await drain();
}
closeSync(fd);
saveRanges(true);
if (failure) {
  console.error(
    `remote-fetch: ${failure.message}${stateFile ? `; ${ranges.total()} of ${size} bytes kept for the next run` : ""}`,
  );
  process.exit(1);
}
if (ranges.total() !== size) {
  console.error(`remote-fetch: got ${ranges.total()} of ${size} bytes`);
  process.exit(1);
}
if (expectedSha) {
  const got = sha256Of(dataFile);
  if (got !== expectedSha) {
    rmSync(path.dirname(dataFile), { recursive: true, force: true });
    console.error(
      `remote-fetch: the file arrived damaged (sha256 ${got}, expected ${expectedSha}); the saved pieces were discarded`,
    );
    process.exit(1);
  }
  try {
    renameSync(dataFile, out);
  } catch {
    copyFileSync(dataFile, out);
  }
  rmSync(path.dirname(dataFile), { recursive: true, force: true });
}
const seconds = (Date.now() - started) / 1000;
console.error(
  `remote-fetch: ${size} bytes in ${seconds.toFixed(1)}s, ${calls} calls${timeouts ? ` (${timeouts} timed out)` : ""}${resumedBytes ? `, ${resumedBytes} bytes resumed` : ""}, pieces up to ${step >= large ? "4 MB" : `${Math.round(step / 1024)} KiB`}${step <= small ? " (the server cuts tool results; whole results need a server with command-token results)" : ""}`,
);
