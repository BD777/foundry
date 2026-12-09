#!/usr/bin/env node
// One long-lived helper for scripts/lib/remote-compute.sh: it talks to a leased compute
// through the server's /api/mcp (operate_resource) for the whole life of a script, so
// the script does not start a `foundry` CLI process (and a JSON parser) for every
// call. Requests come one per line on stdin, answers go one per line to stdout.
//
//   node remote-ops.mjs <leaseId>
//   FOUNDRY_SERVER_URL and FOUNDRY_LEASE_TOKEN (or FOUNDRY_SESSION_TOKEN) in the environment.
//
// Requests (fields are separated by one space; paths contain none):
//   ping                                            → OK
//   run <timeoutSec> <scratch> <commandFile> <stdoutFile> <stderrFile>
//                                                   → OK <exitCode>   (output in the files)
//   op <name> <argsJsonFile> <outFile>              → OK              (result text in outFile)
//   upload <file> <format> <dest> <name> <scratch> [pieceBytes]
//                                                   → OK              (pieces in order, one at a time)
//   get <scratch> <devicePath> <offset> <localFile> → OK <bytes> <truncated>
//                                                      (appends the next piece to localFile)
//   quit
// A failure answers `ERR <one line>`.
import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";

const lease = process.argv[2];
const server = process.env.FOUNDRY_SERVER_URL;
const token =
  process.env.FOUNDRY_LEASE_TOKEN || process.env.FOUNDRY_SESSION_TOKEN;
if (!lease || !server || !token) {
  console.error(
    "usage: FOUNDRY_SERVER_URL=… FOUNDRY_LEASE_TOKEN=… remote-ops.mjs <leaseId>",
  );
  process.exit(2);
}
const requestTimeoutMs = Number(process.env.REMOTE_CLI_TIMEOUT || 2100) * 1000;
// One put_files piece: its base64 must fit the server's limit (768 KiB of text).
const defaultPieceBytes = 560 * 1024;
const largeGet = 4 * 1024 * 1024;
const smallGet = 6000;
let getBytes = largeGet;
let calls = 0;

class OperationError extends Error {
  constructor(message, code, result) {
    super(message);
    this.code = code;
    this.result = result;
  }
}

/** One operation on the lease: its result object. */
async function operate(op, args, timeoutMs = requestTimeoutMs) {
  let response;
  try {
    response = await fetch(new URL("/api/mcp", server), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++calls,
        method: "tools/call",
        params: {
          name: "operate_resource",
          arguments: { leaseId: lease, op, args },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new OperationError(
      `${op}: the request to the server failed or timed out (${error?.cause?.code ?? error?.name ?? error})`,
    );
  }
  let reply;
  try {
    reply = await response.json();
  } catch {
    throw new OperationError(
      `${op}: the server answered ${response.status} without JSON`,
    );
  }
  if (reply.error) throw new OperationError(`${op}: ${reply.error.message}`);
  const text = reply.result?.content?.[0]?.text ?? "";
  let outer;
  try {
    outer = JSON.parse(text);
  } catch {
    // A tool error ("device_error: …") or a result cut to a text budget.
    throw new OperationError(
      `${op}: ${text.slice(0, 300) || `status ${response.status}`}`,
      /^(\w+):/.exec(text)?.[1],
    );
  }
  const result = outer.results?.[0];
  if (!result)
    throw new OperationError(`${op}: ${JSON.stringify(outer).slice(0, 300)}`);
  if (!result.ok)
    throw new OperationError(
      `${op} failed: ${result.errorCode}: ${result.error}`,
      result.errorCode,
      result,
    );
  return result;
}

const oneLine = (text) => String(text).replace(/\s+/g, " ").slice(0, 600);

async function run([timeout, scratch, commandFile, stdoutFile, stderrFile]) {
  const result = await operate(
    "run",
    {
      scratch,
      command: readFileSync(commandFile, "utf8"),
      timeoutSec: Number(timeout),
    },
    (Number(timeout) + 60) * 1000,
  );
  const outcome = JSON.parse(result.text);
  writeFileSync(stdoutFile, outcome.stdout ?? "");
  writeFileSync(stderrFile, outcome.stderr ?? "");
  return `OK ${outcome.exitCode}`;
}

async function op([name, argsFile, outFile]) {
  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  const result = await operate(name, args);
  writeFileSync(outFile, result.text ?? "");
  return "OK";
}

async function upload([file, format, dest, name, scratch, piece]) {
  const size = statSync(file).size;
  const pieceBytes = Math.max(1, Number(piece) || defaultPieceBytes);
  const fd = openSync(file, "r");
  try {
    let offset = 0;
    let stalled = 0;
    // An empty file is one empty piece.
    do {
      const length = Math.min(pieceBytes, size - offset);
      const data = Buffer.alloc(length);
      readSync(fd, data, 0, length, offset);
      try {
        await operate("put_files", {
          scratch,
          upload: name,
          offset,
          data: data.toString("base64"),
          done: offset + length >= size,
          format,
          dest,
        });
        offset += length;
        stalled = 0;
      } catch (error) {
        // The device keeps the bytes it has: if a piece landed and its answer
        // was lost, it says how far it got; ask for the next piece from there.
        const received = error.result?.text
          ? JSON.parse(error.result.text).received
          : undefined;
        if (error.code === "upload_offset" && Number.isInteger(received)) {
          if (++stalled > 3 || received > size) throw error;
          offset = received;
          continue;
        }
        throw error;
      }
    } while (offset < size);
  } finally {
    closeSync(fd);
  }
  return "OK";
}

async function get([scratch, path, offset, localFile]) {
  for (;;) {
    try {
      const result = await operate("get_file", {
        scratch,
        path,
        offset: Number(offset),
        length: getBytes,
      });
      const file = JSON.parse(result.text);
      const data = Buffer.from(file.data, "base64");
      appendFileSync(localFile, data);
      return `OK ${data.length} ${Boolean(file.truncated)}`;
    } catch (error) {
      // A server that cuts tool results to a model's budget answers only small pieces.
      if (
        getBytes > smallGet &&
        error instanceof OperationError &&
        !error.code
      ) {
        getBytes = smallGet;
        continue;
      }
      throw error;
    }
  }
}

const commands = { run, op, upload, get, ping: async () => "OK" };

const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const [command, ...fields] = line.trim().split(" ");
  if (!command) continue;
  if (command === "quit") break;
  const handler = commands[command];
  let answer;
  try {
    if (!handler) throw new OperationError(`unknown request ${command}`);
    answer = await handler(fields);
  } catch (error) {
    answer = `ERR ${oneLine(error?.message ?? error)}`;
  }
  process.stdout.write(`${answer}\n`);
}
