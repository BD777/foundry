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
 * events and ties it to the item as the inbox does.
 */
async function seedConversation(stack, assistant, database, item, count) {
  const session = await stack.ownerRequest("POST", "/api/agent-sessions", {
    workspaceId: assistant.workspaceId,
    provider: "claude",
    profileId: stack.profile,
    prompt: `Start ${item.id}`,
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
    const marker =
      index === 0
        ? `${item.marker}-OLDEST`
        : index === count - 1
          ? `${item.marker}-NEWEST`
          : `${person ? "Q" : "A"} ${index}`;
    const text = `${marker} ${filler}`;
    const id = `evt_${item.id}_${index}`;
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
          id: `msg_${item.id}_${index}`,
          kind: person ? "user" : "assistant",
          text,
          at,
        },
      }),
      at,
    );
  }
  database.exec("COMMIT");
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
  // The first visit's conversation is held back, so what paints before it
  // shows: the row's words and summary must not wait for it.
  let holdThread = true;
  await page.route("**/items/*/thread*", async (route) => {
    if (holdThread) await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items`);
  const row = (text) => page.locator(`button[title="${text}"]`);
  await waitOrExplain(page, row(long.text), "the long item's row");
  const chat = page.getByRole("region", { name: "Item conversation" });
  const header = chat.locator("h2");
  const newest = (item) => chat.getByText(`${item.marker}-NEWEST`).first();

  traffic = [];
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
  console.log(
    `✔ item-switch: title ${titleMs} ms before the conversation (${firstMs} ms with it held 1.5 s), first visit ${Math.round(firstBytes / 1024)} KB for a ${longEvents}-event item, back to it in ${revisits.join("/")} ms (median ${revisitMs}) with no transcript read`,
  );
}
