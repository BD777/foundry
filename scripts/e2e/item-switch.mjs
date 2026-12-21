import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

// DEV-422 B3: switching items is as fast as switching chats. An item's
// conversation is one windowed read by the item (its newest events, not the
// whole transcript); the row paints the pane before the conversation
// arrives; and going back to an item already seen shows its conversation
// from what the tab holds, with no transcript request.

const longEvents = 2400;
const firstVisitBudgetBytes = 300 * 1024;
const revisitBudgetMs = 150;
// The home page lays out more around its conversation than an item's pane.
const homeRevisitBudgetMs = 200;

async function waitOrExplain(page, locator, what, timeout = 30_000) {
  try {
    await locator.waitFor({ timeout });
  } catch (error) {
    const text = await page.locator("body").innerText();
    throw new Error(
      `${what}: ${error.message}\n--- page text ---\n${text.slice(0, 3000)}`,
    );
  }
}

/** A stored event time, as the server writes them (store.EventTimeLayout). */
function eventTime(ms) {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000000Z");
}

/**
 * Starts a real session in the assistant's home (the person's conversation
 * with it), lets it settle, then gives it `count` more turns of stored
 * events marked `${marker}-OLDEST` … `${marker}-NEWEST`.
 */
async function seedSession(stack, assistant, database, marker, prompt, count) {
  const session = await stack.ownerRequest("POST", "/api/agent-sessions", {
    workspaceId: assistant.workspaceId,
    provider: "claude",
    profileId: stack.profile,
    prompt,
    source: "chat",
  });
  await stack.sessionClient(assistant.workspaceId).settle(session.id);
  const start = Date.now() + 1000;
  const insert = database.prepare(
    `INSERT INTO agent_session_events (id, session_id, level, payload_json, created_at, state_key)
     VALUES (?, ?, 'info', ?, ?, '')`,
  );
  const filler =
    "A realistic paragraph of the assistant's reasoning about the item, long enough to weigh what a turn weighs.";
  database.exec("BEGIN");
  for (let index = 0; index < count; index += 1) {
    const at = eventTime(start + index * 10);
    const person = index % 2 === 0;
    const label =
      index === 0
        ? `${marker}-OLDEST`
        : index === count - 1
          ? `${marker}-NEWEST`
          : `${person ? "Q" : "A"} ${index}`;
    const text = `${label} ${filler}`;
    const id = `evt_${session.id}_${index}`;
    insert.run(
      id,
      session.id,
      JSON.stringify({
        id,
        sessionId: session.id,
        at,
        label: person ? "User message" : "Assistant response",
        level: "info",
        detail: text,
        message: {
          id: `msg_${session.id}_${index}`,
          kind: person ? "user" : "assistant",
          text,
          at,
        },
      }),
      at,
    );
  }
  database.exec("COMMIT");
  return { session, start };
}

/**
 * A seeded home session tied to the item as the inbox does: the item's
 * conversation, not the home's.
 */
async function seedConversation(stack, assistant, database, item, count) {
  const { session, start } = await seedSession(
    stack,
    assistant,
    database,
    item.marker,
    `Start ${item.id}`,
    count,
  );
  database
    .prepare(
      `INSERT INTO pa_inbox (id, user_id, assistant_id, channel, message_id, text, status, revision,
        input_id, session_id, created_at, updated_at, item_id)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, 'web', ?, ?, 'delivered', 1, ?, ?, ?, ?, ?)`,
    )
    .run(
      `inbox_${item.id}`,
      assistant.id,
      assistant.id,
      `message_${item.id}`,
      `Start ${item.id}`,
      `input_${item.id}`,
      session.id,
      eventTime(start),
      eventTime(start),
      item.id,
    );
  return session;
}

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemSwitch(stack, page, assistant) {
  const items = [
    {
      id: "pai_web_e2e_switch_long",
      text: "切换测试：长对话事项",
      summary: "长对话的摘要先于对话出现",
      marker: "LONG",
      events: longEvents,
    },
    {
      id: "pai_web_e2e_switch_short",
      text: "切换测试：短对话事项",
      summary: "短对话的摘要",
      marker: "SHORT",
      events: 40,
    },
  ];
  const before = new Date(Date.now() - 60_000).toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const addItem = database.prepare(
      `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, created_at, updated_at, quote, summary, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, '', ?, 'assistant')`,
    );
    for (const item of items)
      addItem.run(
        item.id,
        assistant.id,
        assistant.id,
        item.text,
        before,
        before,
        item.summary,
      );
    for (const item of items)
      await seedConversation(stack, assistant, database, item, item.events);
  } finally {
    database.close();
  }
  const [long, short] = items;
  const thread = await stack.ownerRequest(
    "GET",
    `/api/personal-agent/items/${long.id}/thread`,
  );
  const windowed = thread.sessions.flatMap((session) => session.events);
  assert.ok(
    windowed.length <= 200,
    `the thread read is one window (${windowed.length} events)`,
  );
  assert.ok(
    thread.sessions.some((session) => session.eventsBefore),
    "older events are paged",
  );

  // Every API response during a switch, with its size.
  let traffic = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith("/api/") || url.pathname === "/api/events")
      return;
    const entry = { path: `${url.pathname}${url.search}`, bytes: 0 };
    traffic.push(entry);
    try {
      entry.bytes = (await response.body()).length;
    } catch {
      // A response the page dropped (an aborted read) carried nothing.
    }
  });
  // Every API request, as it leaves: a held answer still counts.
  let requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/") || url.pathname === "/api/events")
      return;
    requests.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  // The first visit's conversation is held back, so what paints before it
  // shows: the row's words and summary must not wait for it.
  let holdThread = true;
  await page.route("**/items/*/thread*", async (route) => {
    if (holdThread) await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  // The assistant's own read is held too, at least 1.5 s and until the
  // conversation shows: the conversation must not wait for it.
  let releaseOverview;
  const overviewGate = new Promise((resolve) => {
    releaseOverview = resolve;
  });
  let overviewAnswered = 0;
  const overviewRoute = (url) =>
    /^\/api\/assistants\/[^/]+$/.test(url.pathname);
  await page.route(overviewRoute, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await Promise.all([
      overviewGate,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    await route.continue();
    overviewAnswered += 1;
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items`);
  const row = (text) => page.locator(`button[title="${text}"]`);
  await waitOrExplain(page, row(long.text), "the long item's row");
  const chat = page.getByRole("region", { name: "Item conversation" });
  const header = chat.locator("h2");
  const newest = (item) => chat.getByText(`${item.marker}-NEWEST`).first();

  traffic = [];
  requests = [];
  const firstClick = Date.now();
  await row(long.text).click();
  await waitOrExplain(
    page,
    header.filter({ hasText: long.text }),
    "the item's title before its conversation",
    5_000,
  );
  const titleMs = Date.now() - firstClick;
  assert.equal(
    await newest(long).count(),
    0,
    "the title shows while the conversation is still on its way",
  );
  // The details beside it (state, sessions, materials) come from the row too.
  const details = page.getByRole("article", { name: "Details" });
  await waitOrExplain(
    page,
    details,
    "the details before the conversation",
    5_000,
  );
  assert.equal(await newest(long).count(), 0, "the details came first");
  await waitOrExplain(page, newest(long), "the long conversation", 30_000);
  const firstMs = Date.now() - firstClick;
  assert.equal(
    overviewAnswered,
    0,
    "the conversation shows before the assistant's own read answers",
  );
  releaseOverview();
  assert.equal(
    await chat.getByText(`${long.marker}-OLDEST`).count(),
    0,
    "only the newest window is shown",
  );
  await page.waitForTimeout(500);
  const firstBytes = traffic.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.ok(
    firstBytes < firstVisitBudgetBytes,
    `the first visit moved ${firstBytes} bytes: ${traffic.map((entry) => `${entry.path} ${entry.bytes}`).join(", ")}`,
  );
  // Neither the assistant's session list nor a whole transcript is read.
  const wholeReads = traffic.filter(
    (entry) =>
      /^\/api\/agent-sessions(\?|$)/.test(entry.path) ||
      /^\/api\/agent-sessions\/[^/?]+$/.test(entry.path),
  );
  assert.deepEqual(
    wholeReads.map((entry) => entry.path),
    [],
    "no session list or full transcript read",
  );
  // What a first open asks for: the item, its conversation, its inbox, its
  // breaks and its runs, each once; the assistant was kept for the list and
  // its skills wait for the person to write.
  const firstReads = requests.map((entry) => entry.replace(/^GET /, ""));
  const readsOf = (pattern) =>
    firstReads.filter((path) => pattern.test(path)).length;
  const firstList = firstReads.join(", ");
  for (const [what, pattern] of [
    ["item", new RegExp(`/items/${long.id}$`)],
    ["conversation", new RegExp(`/items/${long.id}/thread`)],
    ["inbox", new RegExp(`/inbox\\?itemId=${long.id}`)],
    ["breaks", /\/conversation-breaks$/],
    ["runs", new RegExp(`/operations\\?view=list&itemId=${long.id}$`)],
  ])
    assert.equal(readsOf(pattern), 1, `${what} read once: ${firstList}`);
  assert.equal(readsOf(/composer-skills/), 0, `no skills: ${firstList}`);
  assert.equal(
    readsOf(/^\/api\/assistants\/[^/?]+$/),
    0,
    `the assistant is not read again: ${firstList}`,
  );
  assert.equal(
    readsOf(/^\/api\/personal-agent\/operations/),
    0,
    `no account-wide runs: ${firstList}`,
  );
  // Earlier checks leave the account busy (their sessions end, pending
  // counts move): only what names the item is the open's own.
  const itemReads = firstReads.filter((path) => path.includes(long.id));
  // The item, its conversation, its inbox and its runs (breaks are the
  // assistant's, read once above).
  assert.equal(
    itemReads.length,
    4,
    `a first open makes ${itemReads.length} requests of the item: ${firstList}`,
  );
  holdThread = false;

  await row(short.text).click();
  await waitOrExplain(page, newest(short), "the short conversation");

  // Measured in the page, from the click to the frame that holds the item's
  // newest message (the browser's own clock, without the driver's round
  // trips); three times there and back.
  const switchTo = (item) =>
    page.evaluate(
      ({ text, marker }) =>
        new Promise((resolve) => {
          const start = performance.now();
          document.querySelector(`button[title="${text}"]`).click();
          const shown = () => {
            const pane = document.querySelector(
              '[aria-label="Item conversation"]',
            );
            if (pane?.textContent.includes(marker))
              resolve(Math.round(performance.now() - start));
            else requestAnimationFrame(shown);
          };
          shown();
        }),
      { text: item.text, marker: `${item.marker}-NEWEST` },
    );
  traffic = [];
  const revisits = [];
  for (let round = 0; round < 3; round += 1) {
    revisits.push(await switchTo(long));
    await page.waitForTimeout(300);
    await switchTo(short);
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
  const revisitMs = [...revisits].sort((a, b) => a - b)[1];
  const transcriptReads = traffic.filter(
    (entry) =>
      entry.path.includes("/thread") ||
      /^\/api\/agent-sessions\/[^/?]+/.test(entry.path),
  );
  assert.deepEqual(
    transcriptReads.map((entry) => entry.path),
    [],
    "going back reads no transcript",
  );
  assert.ok(
    revisitMs < revisitBudgetMs,
    `going back to a seen item took ${revisits.join(", ")} ms`,
  );
  await page.unroute("**/items/*/thread*");
  await page.unroute(overviewRoute);
  console.log(
    `✔ item-switch: title ${titleMs} ms before the conversation (${firstMs} ms with it and the assistant held 1.5 s), first visit ${itemReads.length} item requests (${firstReads.length} in all) / ${Math.round(firstBytes / 1024)} KB for a ${longEvents}-event item, back to it in ${revisits.join("/")} ms (median ${revisitMs}) with no transcript read`,
  );
  await checkHomeSwitch(stack, page, assistant, () => {
    const seen = traffic;
    traffic = [];
    return seen;
  });
}

/** More home sessions than the session list holds (it stops at 80). */
const homeParts = 90;

/**
 * PA-31: the Assistant home is read as an item is. Its conversation is one
 * windowed read of the home (found from the assistant's projects, never the
 * capped session list), its item conversations left out; going back to it
 * shows it from what the tab holds, with no transcript request.
 */
async function checkHomeSwitch(stack, page, assistant, takeTraffic) {
  const database = new DatabaseSync(stack.database);
  let newest;
  try {
    database.exec("PRAGMA busy_timeout=5000");
    ({ session: newest } = await seedSession(
      stack,
      assistant,
      database,
      "HOME",
      "Start the home",
      longEvents,
    ));
    // Earlier parts of the home, older than every other session: copies of
    // the real one under new ids.
    const copy = database.prepare(
      `INSERT INTO agent_sessions (id, workspace_id, agent_id, device_id, provider, status, parent_session_id,
         payload_json, created_at, updated_at, activity_at)
       SELECT ?, workspace_id, agent_id, device_id, provider, status, parent_session_id,
         json_set(json_remove(payload_json, '$.nativeSessionId'), '$.id', ?, '$.threadId', ?, '$.title', ?, '$.input.id', ?),
         ?, ?, ?
       FROM agent_sessions WHERE id = ?`,
    );
    const oldest = Date.now() - 30 * 86_400_000;
    database.exec("BEGIN");
    for (let index = 0; index < homeParts - 1; index += 1) {
      const id = `sess_web_e2e_home_${String(index).padStart(3, "0")}`;
      const at = eventTime(oldest + index * 60_000);
      copy.run(
        id,
        id,
        id,
        `Earlier part ${index}`,
        `input_${id}`,
        at,
        at,
        at,
        newest.id,
      );
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  const named = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/home-thread?eventsLimit=1",
  );
  const listed = [...named.earlier, ...named.sessions].map(({ id }) => id);
  assert.ok(
    listed.length >= homeParts && listed.at(-1) === newest.id,
    `the home names all its ${homeParts}+ parts, newest last (${listed.length})`,
  );

  const nav = (id) => page.locator(`[data-nav-id="${id}"]`).first();
  const home = () => page.getByText("HOME-NEWEST").first();
  // A browser that never opened an assistant is shown the list first; the
  // sidebar entry opens the one chosen there from then on. Under load the
  // entry can mount the remembered home before falling back to the list
  // (roadmap PA-39), so the home's read is counted from the entry on.
  takeTraffic();
  await nav("assistant").click();
  const open = page.getByRole("button", {
    name: "Open Assistant",
    exact: true,
  });
  await waitOrExplain(page, open, "the assistant list's Open");
  const firstClick = Date.now();
  await open.click();
  await page.waitForURL(/\/assistants?\//);
  await waitOrExplain(page, home(), "the home conversation", 30_000);
  const firstMs = Date.now() - firstClick;
  assert.equal(
    await page.getByText("HOME-OLDEST").count(),
    0,
    "only the newest window is shown",
  );
  for (const marker of ["LONG-NEWEST", "SHORT-NEWEST"])
    assert.equal(
      await page.getByText(marker).count(),
      0,
      `the home leaves the item's conversation (${marker}) out`,
    );
  await page.waitForTimeout(500);
  const first = takeTraffic();
  const firstBytes = first.reduce((sum, entry) => sum + entry.bytes, 0);
  const threadReads = first.filter((entry) =>
    /\/home-thread(\?|$)/.test(entry.path),
  );
  assert.deepEqual(
    threadReads.map((entry) => entry.path.replace(/^.*\/home-thread/, "")),
    ["?eventsLimit=200"],
    `one windowed read of the home; read ${JSON.stringify(first.map((entry) => entry.path))}`,
  );
  const wholeReads = first.filter(
    (entry) =>
      /^\/api\/agent-sessions(\?|$)/.test(entry.path) ||
      /^\/api\/agent-sessions\/[^/?]+$/.test(entry.path) ||
      entry.path.includes("item-conversation-sessions"),
  );
  assert.deepEqual(
    wholeReads.map((entry) => entry.path),
    [],
    "no session list or full transcript read",
  );
  assert.ok(
    firstBytes < firstVisitBudgetBytes,
    `the first visit moved ${firstBytes} bytes: ${first.map((entry) => `${entry.path} ${entry.bytes}`).join(", ")}`,
  );

  // Measured in the page from the click to the frame that holds the home's
  // newest message; three times to the items and back.
  const switchTo = (id, marker) =>
    page.evaluate(
      ({ id, marker }) =>
        new Promise((resolve, reject) => {
          const start = performance.now();
          document.querySelector(`[data-nav-id="${id}"]`).click();
          const shown = () => {
            if (
              location.pathname.startsWith(
                id === "items" ? "/items" : "/assistant",
              ) &&
              (!marker || document.body.textContent.includes(marker))
            )
              resolve(Math.round(performance.now() - start));
            else if (performance.now() - start > 15_000)
              reject(
                new Error(
                  `${id} did not show ${marker ?? "its page"} at ${location.pathname}: ${document.body.innerText.slice(0, 1500)}`,
                ),
              );
            else requestAnimationFrame(shown);
          };
          shown();
        }),
      { id, marker },
    );
  const revisits = [];
  for (let round = 0; round < 3; round += 1) {
    await switchTo("items");
    await page.waitForTimeout(300);
    revisits.push(await switchTo("assistant", "HOME-NEWEST"));
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
  const revisitMs = [...revisits].sort((a, b) => a - b)[1];
  const transcriptReads = takeTraffic().filter(
    (entry) =>
      entry.path.includes("thread") ||
      /^\/api\/agent-sessions(\/[^/?]+)?(\?|$)/.test(entry.path),
  );
  assert.deepEqual(
    transcriptReads.map((entry) => entry.path),
    [],
    "going back to the home reads no transcript",
  );
  assert.ok(
    revisitMs < homeRevisitBudgetMs,
    `going back to the home took ${revisits.join(", ")} ms`,
  );
  console.log(
    `✔ home-switch: first visit ${firstMs} ms, ${Math.round(firstBytes / 1024)} KB, one windowed read of a ${listed.length}-part home (${longEvents} events in its newest), back to it in ${revisits.join("/")} ms (median ${revisitMs}) with no transcript read`,
  );
}
