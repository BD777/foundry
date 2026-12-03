#!/usr/bin/env node
// Deterministic full-stack CI scenarios against a real Server + real Worker +
// fake Claude CLI (reusing scripts/lib/hermetic-stack.mjs):
//   - multi-turn: two-turn native resume (codeword recall across turns)
//   - cancel-continue: cancel an active sleep turn, then continue with native context
//   - worker-restart (C19): kill -9 Worker mid-input, restart, verify topology
//     outcome (alive host completes DONE; dead host marks lost <= 60s), and resume.
//
// Usage:
//   node scripts/ci-worker-restart.mjs --server-binary <foundry-server> [--worker-cli <dist/cli.js>] [--cases worker-restart,multi-turn,cancel-continue] [--keep]
import { parseArgs } from "node:util";
import {
  executionHosts,
  processAlive,
} from "./lib/execution-host-topology.mjs";
import { HermeticStack, check, sleep } from "./lib/hermetic-stack.mjs";

const LOST_WITHIN_MS = 60_000;
const HOST_SETTLE_MS = 2000;

const { values } = parseArgs({
  options: {
    "server-binary": { type: "string" },
    "worker-cli": { type: "string" },
    cases: { type: "string" },
    keep: { type: "boolean" },
  },
});

async function multiTurnResume(stack, live) {
  const session = await live.start("Remember codeword ECHO-71.");
  const first = await live.settle(session.id);
  check(
    first.status === "completed" && first.response === "OK",
    `first turn: ${first.status} ${first.response ?? first.error}`,
  );
  await live.send(session.id, "Which codeword did I give you?");
  const second = await live.settle(session.id);
  check(
    second.status === "completed" && second.response === "ECHO-71",
    `second turn resume: ${second.status} ${second.response ?? second.error}`,
  );
  return `two turns on ${session.id} recalled ECHO-71`;
}

async function cancelAndContinue(stack, live) {
  const session = await live.start("Remember codeword MANGO-9.");
  const first = await live.settle(session.id);
  check(first.status === "completed", `seed turn failed: ${first.status}`);

  await live.send(session.id, "sleep 60");
  await live.running(session.id);
  await sleep(1000);
  await live.cancel(session.id);
  const canceled = await live.settle(session.id);
  check(
    canceled.status === "canceled",
    `expected canceled status, got ${canceled.status}`,
  );

  await live.send(session.id, "Which codeword did I give you?");
  const resumed = await live.settle(session.id);
  check(
    resumed.status === "completed" && resumed.response === "MANGO-9",
    `continue after cancel: ${resumed.status} ${resumed.response ?? resumed.error}`,
  );
  return `canceled sleep turn on ${session.id} and resumed with MANGO-9`;
}

/** C19: Worker killed mid-input; next input continues the native session. */
async function workerRestart(stack, live) {
  const session = await live.start(
    "Remember the codeword PEAR-4. Use Bash to run: sleep 90; then reply DONE.",
  );
  await live.running(session.id);
  await sleep(8000);
  const hosts = executionHosts(stack.state);
  const killedAt = Date.now();
  await stack.killWorker();
  await sleep(HOST_SETTLE_MS);
  const hostAlive = hosts.some((host) => processAlive(host.pid));
  const hostName =
    hosts.length > 0
      ? `execution host ${hosts.map((host) => host.pid).join(", ")}`
      : "no execution host (the turn ran inside the Worker)";
  stack.startWorker();
  const settled = await live.settle(session.id);
  const seconds = Math.round((Date.now() - killedAt) / 1000);
  let outcome;
  if (hostAlive) {
    check(
      settled.status === "completed" && /DONE/.test(settled.response ?? ""),
      `${hostName} alive after the kill, so the input should complete with DONE: ${settled.status} ${settled.response ?? settled.error}`,
    );
    outcome = `${hostName} alive after the kill: the input completed with DONE after ${seconds}s`;
  } else {
    check(
      settled.status === "failed" &&
        /result was lost/.test(settled.error ?? ""),
      `${hostName} gone after the kill, so the input should be lost: ${settled.status} ${settled.response ?? settled.error}`,
    );
    check(
      seconds * 1000 <= LOST_WITHIN_MS,
      `the input was lost after ${seconds}s, over ${LOST_WITHIN_MS / 1000}s`,
    );
    outcome = `${hostName} gone after the kill: the input was lost ${seconds}s after the kill`;
  }
  console.log(`path: ${hostAlive ? "alive" : "dead"}; ${outcome}`);
  await live.send(
    session.id,
    "Ignore the interrupted task. Which codeword did I give you? Reply with just it.",
  );
  const resumed = await live.settle(session.id);
  check(
    resumed.response === "PEAR-4",
    `continue after the restart: ${resumed.response ?? resumed.error}`,
  );
  check(
    !(resumed.events ?? []).some((event) =>
      /Restarted runtime/.test(event.label),
    ),
    "the native context was dropped after the restart",
  );
  return `${outcome}; the next message resumed with PEAR-4`;
}

const ALL_CASES = {
  "multi-turn": multiTurnResume,
  "cancel-continue": cancelAndContinue,
  "worker-restart": workerRestart,
};

async function main() {
  const selected = values.cases
    ? values.cases
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : ["multi-turn", "cancel-continue", "worker-restart"];
  for (const name of selected) {
    check(
      ALL_CASES[name],
      `unknown case ${name}; available: ${Object.keys(ALL_CASES).join(", ")}`,
    );
  }

  const stack = new HermeticStack({
    serverBinary: values["server-binary"],
    workerCLI: values["worker-cli"],
    ownerUsername: "ci-recovery-owner",
    prefix: "foundry-ci-recovery-",
  });
  let failed = false;
  try {
    await stack.boot();
    const workspace = await stack.waitWorkerOnline();
    const live = stack.sessionClient(workspace.id);
    for (const name of selected) {
      const detail = await ALL_CASES[name](stack, live);
      console.log(`✔ ${name}: ${detail}`);
    }
  } catch (error) {
    failed = true;
    console.error(`✖ ${error.message}`);
    stack.printLogTails();
  } finally {
    await stack.teardown(values.keep);
  }
  if (stack.leaked) failed = true;
  process.exitCode = failed ? 1 : 0;
}

await main();
