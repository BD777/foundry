// CHAT-31 request/bytes budget case for the hermetic web e2e.
//
// Seeds a workspace as heavy as a real person's (many chats with long
// prompts, a big archive, hundreds of finished process work items, resolved
// pending items, assistant operations), then keeps three pages open and idle
// (Chats on a live chat, Pending, Assistant home) and counts every request
// the browser makes and every body byte it receives. Each page must stay
// inside the budget below; the table of top endpoints is printed on every
// run so the before/after of the live-data work is visible.
//
// Budgets are the design targets of docs/live-data-design.md. Never loosen
// them to make a run pass.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { check, sleep } from "../lib/hermetic-stack.mjs";

// Budgets: per page, while idle. Bytes are uncompressed response body bytes
// (the hermetic Server has no nginx gzip in front of it).
export const MAX_IDLE_REQUESTS_PER_MINUTE = 10;
export const MAX_IDLE_BODY_KB_PER_MINUTE = 150;
// The shell's JS: index.html's scripts and modulepreloads with their static
// imports, from the built dist (deterministic). What each page loads before
// its load event is printed too, but depends on timing and is not asserted.
export const MAX_FIRST_SCREEN_JS_GZIP_KB = 500;

const IDLE_SECONDS = Number(process.env.REQUEST_BUDGET_IDLE_SECONDS ?? 180);
// The page is idle once nothing but the event stream is in flight for this long.
const QUIET_MS = 3_000;
const QUIET_TIMEOUT_MS = 60_000;

const SEED = {
  sessions: 130,
  archived: 65,
  processWork: 320,
  scheduleWork: 3,
  agentWork: 2,
  resolvedPending: 110,
  openPending: 6,
  operations: 40,
};

const PARAGRAPH =
  "Compare the quarterly export of the synthetic ledger against the archived " +
  "snapshots, list every row whose total drifted by more than one percent, " +
  "explain the likely cause for each (rounding, late postings, currency " +
  "conversion, duplicate imports) and propose the smallest correction that " +
  "keeps the audit trail intact. Keep the wording of the original request " +
  "visible in the summary so the reviewer can match answers to questions. ";

function longPrompt(label, minBytes = 4200) {
  let text = `${label}\n\n`;
  for (let part = 1; text.length < minBytes; part += 1) {
    text += `${part}. ${PARAGRAPH}\n\n`;
  }
  return text;
}

const minutesAgo = (minutes) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

function seedDatabase(stack, { assistant, project, template }) {
  const database = new DatabaseSync(stack.database);
  const ids = { sessions: [], archived: [], open: [] };
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const userId = database
      .prepare("SELECT owner_user_id AS id FROM assistants WHERE id = ?")
      .get(assistant.id).id;
    const row = database
      .prepare("SELECT * FROM agent_sessions WHERE id = ?")
      .get(template.id);
    const base = JSON.parse(row.payload_json);
    delete base.events;
    delete base.nativeSessionId;
    delete base.forkNativeSessionId;
    delete base.dispatchId;

    const insertSession = database.prepare(
      `INSERT INTO agent_sessions
       (id, workspace_id, agent_id, device_id, provider, status, parent_session_id,
        payload_json, created_at, updated_at, activity_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
    );
    for (let index = 0; index < SEED.sessions; index += 1) {
      const id = `sess_budget_${String(index).padStart(3, "0")}`;
      const at = minutesAgo(30 + index * 25);
      const prompt = longPrompt(`Budget chat ${index}`);
      const payload = {
        ...base,
        id,
        title: `Budget chat ${index}: quarterly ledger comparison`,
        prompt,
        input: { ...base.input, id: `input_${id}`, prompt },
        answerRevision: `rev_${id}`,
        createdAt: at,
        startedAt: at,
        lastActivityAt: at,
        activityAt: at,
        completedAt: at,
      };
      insertSession.run(
        id,
        row.workspace_id,
        row.agent_id,
        row.device_id,
        row.provider,
        row.status,
        JSON.stringify(payload),
        at,
        at,
        at,
      );
      (index < SEED.archived ? ids.archived : ids.sessions).push(id);
    }

    const work = database.prepare(
      `INSERT INTO session_work (id, thread_id, session_id, device_id, payload_json, change_seq)
       VALUES (?, ?, ?, ?, ?, 0)`,
    );
    const saveWork = (id, fields) => {
      const at = fields.at ?? minutesAgo(90);
      const payload = {
        id,
        sessionId: template.id,
        threadId: template.id,
        workspaceId: project.id,
        deviceId: stack.deviceId,
        management: "observed",
        desiredState: "enabled",
        revision: 1,
        generation: 1,
        createdAt: at,
        updatedAt: at,
        allowedActions: [],
        spec: {},
        ...fields.item,
        observation: {
          at,
          confirmedRevision: 1,
          ...fields.item.observation,
        },
      };
      work.run(
        id,
        template.id,
        template.id,
        stack.deviceId,
        JSON.stringify(payload),
      );
    };
    for (let index = 0; index < SEED.processWork; index += 1) {
      const startedAt = minutesAgo(600 - index);
      saveWork(`work_budget_process_${index}`, {
        at: startedAt,
        item: {
          kind: "process",
          source: "process",
          sourceId: String(41_000 + index),
          title: `pnpm --filter @foundry/web test -- shard ${index}`,
          spec: {
            argv: [
              "pnpm",
              "--filter",
              "@foundry/web",
              "test",
              `shard-${index}`,
            ],
            cwd: project.rootPath ?? stack.workspace,
          },
          observation: {
            processRole: "background",
            status: "completed",
            startedAt,
            endedAt: minutesAgo(599 - index),
            exitCode: 0,
          },
        },
      });
    }
    for (let index = 0; index < SEED.scheduleWork; index += 1) {
      saveWork(`work_budget_schedule_${index}`, {
        item: {
          kind: "schedule",
          source: "claude",
          sourceId: `cron_${index}`,
          title: `Check the nightly export ${index}`,
          spec: {
            schedule: `${index * 10} 3 * * *`,
            recurring: true,
            prompt: "Check the nightly export and report drift.",
            timeZone: "Etc/UTC",
          },
          observation: {
            status: "idle",
            nextFireAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
          },
        },
      });
    }
    for (let index = 0; index < SEED.agentWork; index += 1) {
      saveWork(`work_budget_agent_${index}`, {
        item: {
          kind: "agent",
          source: "claude",
          sourceId: `agent_${index}`,
          title: `Review helper ${index}`,
          observation:
            index === 0
              ? { status: "running", startedAt: minutesAgo(20) }
              : {
                  status: "completed",
                  startedAt: minutesAgo(80),
                  endedAt: minutesAgo(70),
                },
        },
      });
    }

    const pending = database.prepare(
      `INSERT INTO pending_items
       (id, user_id, workspace_id, session_id, issue_id, source, item_key, state, payload_json,
        created_at, updated_at, resolved_at, handler, assistant_id, deadline_at,
        acknowledged_at, notified_at, outcome)
       VALUES (?, ?, ?, ?, '', 'turn_failed', ?, ?, ?, ?, ?, ?, 'person', ?, '', '', '', ?)`,
    );
    const savePending = (index, state) => {
      const sessionId = ids.sessions[index % ids.sessions.length];
      const id = `pend_budget_${state}_${index}`;
      const createdAt = minutesAgo(
        state === "open" ? 15 + index : 120 + index * 40,
      );
      const resolvedAt = state === "open" ? "" : minutesAgo(100 + index * 30);
      const key = `budget-failure:${state}:${index}`;
      const payload = {
        id,
        workspaceId: project.id,
        sessionId,
        source: "turn_failed",
        key,
        state,
        title: "The chat stopped before it finished",
        excerpt: `The provider reported a temporary failure while handling request ${index}.`,
        context: longPrompt(`Failure context ${index}`, 1500),
        occurrences: 1,
        failureCategory: "provider_error",
        failureProvider: "claude",
        failureSessions: [sessionId],
        createdAt,
        updatedAt: resolvedAt || createdAt,
        resolvedAt,
      };
      pending.run(
        id,
        userId,
        project.id,
        sessionId,
        key,
        state,
        JSON.stringify(payload),
        createdAt,
        resolvedAt || createdAt,
        resolvedAt,
        assistant.id,
        state === "open" ? "" : "auto_resolved",
      );
    };
    for (let index = 0; index < SEED.openPending; index += 1) {
      savePending(index, "open");
      ids.open.push(index);
    }
    for (let index = 0; index < SEED.resolvedPending; index += 1) {
      savePending(index, index % 3 === 0 ? "dismissed" : "done");
    }

    const operation = database.prepare(
      `INSERT INTO pa_operations
       (id, user_id, assistant_id, item_id, intent_revision, step_key, input_id, status, revision,
        created_at, updated_at, request_hash, payload_json)
       VALUES (?, ?, ?, ?, 1, 'start', ?, 'cancelled', 1, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < SEED.operations; index += 1) {
      const id = `pao_budget_${index}`;
      const at = minutesAgo(200 + index * 15);
      const payload = {
        id,
        itemId: `pai_budget_${index}`,
        intentRevision: 1,
        stepKey: "start",
        workspaceId: project.id,
        sourceSessionId: template.id,
        inputId: `input_${id}`,
        prompt: longPrompt(`Assistant operation ${index}`),
        binding: {
          deviceId: stack.deviceId,
          profileId: stack.profile,
          runtime: "claude",
          model: "claude-sonnet",
          reason: "Synthetic budget fixture.",
        },
        status: "cancelled",
        reason: "assistant_stopped_before_dispatch",
        revision: 1,
        createdAt: at,
        updatedAt: at,
      };
      operation.run(
        id,
        userId,
        assistant.id,
        payload.itemId,
        payload.inputId,
        at,
        at,
        `budget-hash-${index}`,
        JSON.stringify(payload),
      );
    }
  } finally {
    database.close();
  }
  return ids;
}

async function seedWorkspace(stack, assistant, project) {
  const prompt = longPrompt("Live budget chat");
  const live = await stack.ownerRequest("POST", "/api/agent-sessions", {
    workspaceId: project.id,
    provider: "claude",
    profileId: stack.profile,
    prompt,
    source: "chat",
    title: "Live budget chat",
  });
  const settled = await stack.sessionClient(project.id).settle(live.id);
  check(
    settled.answerRevision,
    "the live chat fixture needs a finished answer",
  );

  // The Server is stopped while rows are written so nothing it keeps in
  // memory can disagree with the seeded database.
  await stack.stopServer();
  const ids = seedDatabase(stack, { assistant, project, template: settled });
  await stack.startServer();
  await stack.login();
  await stack.waitWorkerOnline();

  for (let start = 0; start < ids.archived.length; start += 25) {
    await stack.ownerRequest("POST", "/api/chats/archive", {
      workspaceId: project.id,
      chatIds: ids.archived.slice(start, start + 25),
    });
  }
  return { liveId: settled.id, ...ids };
}

async function assertSeeded(stack, assistant, project, seeded) {
  const sessions = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions?workspaceId=${project.id}`,
  );
  check(
    sessions.length >= SEED.sessions - SEED.archived,
    `seeded chats missing from the session list (${sessions.length})`,
  );
  const archived = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions?workspaceId=${project.id}&archived=only`,
  );
  check(
    archived.length >= SEED.archived,
    `seeded archived chats missing (${archived.length})`,
  );
  const work = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions/${seeded.liveId}/work`,
  );
  check(
    work.items.length >= SEED.processWork,
    `seeded process work missing (${work.items.length})`,
  );
  const pending = await stack.ownerRequest("GET", "/api/pending-items");
  const open = pending.items.filter((item) => item.state === "open");
  check(
    open.length >= SEED.openPending &&
      pending.items.length >= SEED.resolvedPending,
    `seeded pending items missing (open ${open.length} of ${pending.items.length})`,
  );
  const operations = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/operations",
  );
  check(
    operations.length >= SEED.operations,
    `seeded assistant operations missing (${operations.length})`,
  );
}

// Every request the page makes and every body byte it receives, from the
// Chrome network layer: counting streamed bodies (the event stream) as they
// arrive, and counting a request only when it left the browser.
async function recordTraffic(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const byId = new Map();
  cdp.on("Network.requestWillBeSent", (event) => {
    const previous = byId.get(event.requestId);
    if (previous && event.redirectResponse) previous.done = true;
    const url = new URL(event.request.url);
    byId.set(event.requestId, {
      method: event.request.method,
      path: url.pathname,
      type: event.type,
      startedAt: Date.now(),
      chunks: [],
      wire: 0,
      done: false,
      cached: false,
    });
  });
  cdp.on("Network.requestServedFromCache", (event) => {
    const request = byId.get(event.requestId);
    if (request) request.cached = true;
  });
  cdp.on("Network.dataReceived", (event) => {
    byId.get(event.requestId)?.chunks.push({
      at: Date.now(),
      bytes: event.dataLength,
    });
  });
  const finish = (event) => {
    const request = byId.get(event.requestId);
    if (!request) return;
    request.done = true;
    request.wire = event.encodedDataLength ?? 0;
  };
  cdp.on("Network.loadingFinished", finish);
  cdp.on("Network.loadingFailed", finish);
  const sent = () => [...byId.values()].filter((request) => !request.cached);
  return {
    sent,
    inFlightReads: () =>
      sent().filter(
        (request) => !request.done && request.type !== "EventSource",
      ),
    window(from, to) {
      const requests = sent().filter(
        (request) => request.startedAt >= from && request.startedAt < to,
      );
      const bytesOf = (request) =>
        request.chunks
          .filter((chunk) => chunk.at >= from && chunk.at < to)
          .reduce((sum, chunk) => sum + chunk.bytes, 0);
      // A request begun before the window can still stream into it.
      const streaming = sent().filter(
        (request) =>
          request.startedAt < from && request.chunks.some((c) => c.at >= from),
      );
      return {
        requests,
        total: requests.length,
        bytes:
          requests.reduce((sum, request) => sum + bytesOf(request), 0) +
          streaming.reduce((sum, request) => sum + bytesOf(request), 0),
        bytesOf,
        streaming,
      };
    },
  };
}

const endpointName = (request) =>
  `${request.method} ${request.path.replace(
    /\b(?:sess|native_claude|native_codex|pend|pao|work|ws|dev|iss|pai|asst)_[A-Za-z0-9-]+/g,
    ":id",
  )}`;

function topEndpoints(window, limit = 8) {
  const groups = new Map();
  for (const request of [...window.requests, ...window.streaming]) {
    const name = endpointName(request);
    const group = groups.get(name) ?? { name, count: 0, bytes: 0 };
    if (request.startedAt >= window.from) group.count += 1;
    group.bytes += window.bytesOf(request);
    groups.set(name, group);
  }
  return [...groups.values()];
}

// seconds is the window length; without it (the load window) no rate is shown.
function printTable(label, rows, seconds) {
  const minutes = seconds && seconds / 60;
  const line = (cells) =>
    `  ${cells[0].padEnd(64)} ${String(cells[1]).padStart(6)} ${String(cells[2]).padStart(9)} ${String(cells[3]).padStart(9)}`;
  console.log(`\n${label}`);
  console.log(line(["endpoint", "count", "KB", "KB/min"]));
  for (const row of rows) {
    const kb = row.bytes / 1024;
    console.log(
      line([
        row.name.slice(0, 64),
        row.count,
        kb.toFixed(1),
        minutes ? (kb / minutes).toFixed(1) : "",
      ]),
    );
  }
}

/** index.html's scripts and modulepreloads with their static imports, gzip KB. */
function shellJsGzipKb(webDist) {
  const html = readFileSync(join(webDist, "index.html"), "utf8");
  const files = new Set();
  for (const tag of html.match(/<(script|link)\b[^>]*>/g) ?? []) {
    const url = tag.match(
      tag.startsWith("<script") ? /src="([^"]+)"/ : /href="([^"]+)"/,
    )?.[1];
    const loads = tag.startsWith("<script") || /rel="modulepreload"/.test(tag);
    if (url && loads && url.endsWith(".js")) files.add(url.replace(/^\//, ""));
  }
  const queue = [...files];
  while (queue.length) {
    const code = readFileSync(join(webDist, queue.pop()), "utf8");
    for (const match of code.matchAll(
      /(?:^|[;}\s])(?:import|export)\s*(?:[^"';]*?from\s*)?"\.\/([^"]+\.js)"/g,
    )) {
      const dep = join("assets", match[1]);
      if (!files.has(dep)) {
        files.add(dep);
        queue.push(dep);
      }
    }
  }
  let bytes = 0;
  for (const file of files)
    bytes += gzipSync(readFileSync(join(webDist, file))).length;
  return bytes / 1024;
}

function firstScreenJs(webDist, requests) {
  const seen = new Set();
  let gzipBytes = 0;
  for (const request of requests) {
    if (!request.path.endsWith(".js") || seen.has(request.path)) continue;
    seen.add(request.path);
    try {
      gzipBytes += gzipSync(
        readFileSync(join(webDist, request.path.replace(/^\//, ""))),
      ).length;
    } catch {
      // Not a file of the built dist (for example a path the Server answers itself).
    }
  }
  return { files: seen.size, gzipKb: gzipBytes / 1024 };
}

async function measurePage(stack, context, spec) {
  const page = await context.newPage();
  const traffic = await recordTraffic(page);
  const loadFrom = Date.now();
  await page.goto(`${stack.base}${spec.path}`, { waitUntil: "load" });
  // The first screen is what the document loads before its load event;
  // page code preloaded afterwards, while the browser idles, is not.
  const loadedAt = Date.now();
  if (spec.ready) await spec.ready(page);
  // Idle starts when only the event stream is still open.
  let quietSince = Date.now();
  const deadline = Date.now() + QUIET_TIMEOUT_MS;
  while (Date.now() - quietSince < QUIET_MS && Date.now() < deadline) {
    await sleep(250);
    if (traffic.inFlightReads().length > 0) quietSince = Date.now();
  }
  const idleFrom = Date.now();
  const load = traffic.window(loadFrom, idleFrom);
  load.from = loadFrom;
  await sleep(IDLE_SECONDS * 1000);
  const idleTo = Date.now();
  const idle = traffic.window(idleFrom, idleTo);
  idle.from = idleFrom;
  const seconds = (idleTo - idleFrom) / 1000;
  const js = firstScreenJs(
    stack.webDistDir,
    traffic.window(loadFrom, loadedAt).requests,
  );
  await page.close();
  return { spec, load, idle, seconds, js };
}

export async function checkRequestBudget(stack, browser, assistant) {
  const workspaces = await stack.request("GET", "/api/workspaces");
  const project = workspaces.find(({ id }) => id !== assistant.workspaceId);
  check(project, "the request budget needs a project workspace");
  const seeded = await seedWorkspace(stack, assistant, project);
  await assertSeeded(stack, assistant, project, seeded);

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
  });
  await context.addCookies(
    stack.cookie.split("; ").map((pair) => {
      const [name, ...value] = pair.split("=");
      return { name, value: value.join("="), url: stack.base };
    }),
  );
  const pages = [
    {
      name: "Chats (live chat open)",
      path: `/chats/${seeded.liveId}?workspace=${project.id}`,
      ready: (page) =>
        page.getByText("Live budget chat").first().waitFor({ timeout: 30_000 }),
    },
    { name: "Pending", path: "/pending" },
    {
      name: "Assistant home",
      path: `/assistants/${assistant.id}`,
    },
  ];
  const results = [];
  for (const spec of pages) {
    results.push(await measurePage(stack, context, spec));
  }
  await context.close();

  const failures = [];
  console.log(
    `\nRequest budget: ${pages.length} pages idle for ${IDLE_SECONDS}s each; ` +
      `budgets ${MAX_IDLE_REQUESTS_PER_MINUTE} requests/min, ${MAX_IDLE_BODY_KB_PER_MINUTE} KB/min, ` +
      `shell JS ${MAX_FIRST_SCREEN_JS_GZIP_KB} KB gzip`,
  );
  for (const result of results) {
    const minutes = result.seconds / 60;
    const perMinute = result.idle.total / minutes;
    const kbPerMinute = result.idle.bytes / 1024 / minutes;
    const loadKb = result.load.bytes / 1024;
    console.log(
      `\n== ${result.spec.name}: idle ${perMinute.toFixed(1)} requests/min, ` +
        `${kbPerMinute.toFixed(1)} KB/min; load ${result.load.total} requests, ` +
        `${loadKb.toFixed(0)} KB; first-screen JS ${result.js.gzipKb.toFixed(0)} KB gzip ` +
        `(${result.js.files} files)`,
    );
    printTable(
      "  idle, by endpoint",
      topEndpoints(result.idle)
        .sort((a, b) => b.count - a.count)
        .slice(0, 8),
      result.seconds,
    );
    printTable(
      "  idle, by bytes",
      topEndpoints(result.idle)
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 8),
      result.seconds,
    );
    printTable(
      "  load, by bytes",
      topEndpoints(result.load)
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 8),
    );
    if (perMinute > MAX_IDLE_REQUESTS_PER_MINUTE) {
      failures.push(
        `${result.spec.name}: ${perMinute.toFixed(1)} requests/min idle exceeds ${MAX_IDLE_REQUESTS_PER_MINUTE}`,
      );
    }
    if (kbPerMinute > MAX_IDLE_BODY_KB_PER_MINUTE) {
      failures.push(
        `${result.spec.name}: ${kbPerMinute.toFixed(1)} KB/min idle exceeds ${MAX_IDLE_BODY_KB_PER_MINUTE}`,
      );
    }
  }
  const shellKb = shellJsGzipKb(stack.webDistDir);
  console.log(
    `shell JS (index.html and its static imports): ${shellKb.toFixed(0)} KB gzip`,
  );
  if (shellKb > MAX_FIRST_SCREEN_JS_GZIP_KB) {
    failures.push(
      `shell JS ${shellKb.toFixed(0)} KB gzip exceeds ${MAX_FIRST_SCREEN_JS_GZIP_KB}`,
    );
  }
  check(
    failures.length === 0,
    `request budget exceeded:\n  ${failures.join("\n  ")}`,
  );
  console.log(
    `✔ request-budget: ${pages.length} idle pages stay within the request and byte budgets`,
  );
}
