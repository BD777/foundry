import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// DEV-422 B2: an item's state comes from the server's activity, read the same
// way in every place it shows. While the item's holder runs, its list row,
// its header, its Sessions panel and its conversation footer all say so (the
// 2026-12-15 screenshot had "nothing running", a stale Idle and only the
// footer right). What needs the person (its turn, or something that went
// wrong with nobody on it) is pinned above the days under 「Needs you」.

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

const ids = {
  running: "pai_web_e2e_activity_running",
  cancelled: "pai_web_e2e_activity_cancelled",
  unread: "pai_web_e2e_activity_unread",
  quiet: "pai_web_e2e_activity_quiet",
};

// The person was asked about the cancelled step (itemwatch's item_attention
// entry, DEV-422): the item page says so once, in its attention notice, and
// the reply there answers the entry.
const attentionEntryId = "pnd_web_e2e_activity_attention";

const texts = {
  running:
    "把 Redis 迁移到 Hive 的操作指南按评审意见改完，并补上回滚步骤和验证命令",
  cancelled: "Rotate the staging certificates before Friday's release train",
  unread: "Compare the three message-queue options and recommend one",
  quiet: "Collect the Q1 vendor invoices for finance",
};

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemActivity(stack, page, assistant, screenshots) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "the activity check needs a project workspace");
  // A helper that already finished its part, and the item's own
  // conversation turn that runs now (the fake runtime sleeps on "sleep N").
  const project = stack.sessionClient(workspace.id);
  const helper = await project.start("Draft the guide and ask which cluster");
  await project.settle(helper.id);
  const home = stack.sessionClient(assistant.workspaceId);
  const holder = await home.start(
    "sleep 150 — answer the helper's question and go on with the guide",
  );
  await home.running(holder.id);

  const now = new Date().toISOString();
  const before = new Date(Date.now() - 60_000).toISOString();
  const yesterday = new Date(Date.now() - 26 * 60 * 60_000).toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const addItem = database.prepare(
      `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, '', '', ?, 'assistant')`,
    );
    const working = JSON.stringify({ mode: "execute", progress: "working" });
    addItem.run(
      ids.running,
      assistant.id,
      assistant.id,
      texts.running,
      workspace.id,
      before,
      now,
      working,
    );
    addItem.run(
      ids.cancelled,
      assistant.id,
      assistant.id,
      texts.cancelled,
      workspace.id,
      yesterday,
      yesterday,
      JSON.stringify({ mode: "execute", progress: "ready" }),
    );
    addItem.run(
      ids.unread,
      assistant.id,
      assistant.id,
      texts.unread,
      workspace.id,
      yesterday,
      yesterday,
      JSON.stringify({ mode: "execute", progress: "review" }),
    );
    addItem.run(
      ids.quiet,
      assistant.id,
      assistant.id,
      texts.quiet,
      workspace.id,
      before,
      before,
      JSON.stringify({ mode: "record", progress: "inbox" }),
    );
    database
      .prepare("UPDATE pa_items SET holder_session_id = ? WHERE id = ?")
      .run(holder.id, ids.running);
    database
      .prepare(
        `INSERT INTO pa_item_helpers (session_id, assistant_id, item_id, created_at, status, ended_at)
         VALUES (?, ?, ?, ?, 'done', ?)`,
      )
      .run(helper.id, assistant.id, ids.running, before, before);
    // The running turn is the item's own conversation, as the inbox ties it.
    database
      .prepare(
        `INSERT INTO pa_inbox (id, user_id, assistant_id, channel, message_id, text, status, revision,
          input_id, session_id, created_at, updated_at, item_id)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, 'web', ?, ?, 'delivered', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        "inbox_web_e2e_activity",
        assistant.id,
        assistant.id,
        "message_web_e2e_activity",
        "Answer the helper and go on",
        holder.input?.id ?? "input_web_e2e_activity",
        holder.id,
        now,
        now,
        ids.running,
      );
    // A step cancelled because its intent changed, with nothing after it
    // (pai_814489d6): something went wrong and nobody is on it.
    const operation = {
      id: "paop_web_e2e_activity",
      itemId: ids.cancelled,
      intentRevision: 1,
      stepKey: "rotate-certs",
      workspaceId: workspace.id,
      sourceSessionId: holder.id,
      inputId: "input_web_e2e_activity_op",
      prompt: "Rotate the certificates.",
      status: "cancelled",
      reason: "intent_changed",
      revision: 3,
      createdAt: yesterday,
      updatedAt: yesterday,
    };
    database
      .prepare(
        `INSERT INTO pa_operations
          (id, user_id, assistant_id, item_id, intent_revision, step_key, input_id, status, revision,
           lease_until, created_at, updated_at, request_hash, payload_json)
          VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 1, ?, ?, 'cancelled', 3, '', ?, ?, 'web-e2e', ?)`,
      )
      .run(
        operation.id,
        assistant.id,
        assistant.id,
        ids.cancelled,
        operation.stepKey,
        operation.inputId,
        yesterday,
        yesterday,
        JSON.stringify(operation),
      );
    const attentionKey = `item_attention:${ids.cancelled}:dispatch_cancelled:${yesterday}`;
    database
      .prepare(
        `INSERT INTO pending_items (id, user_id, assistant_id, workspace_id, session_id, source, item_key, state,
          payload_json, created_at, updated_at, handler)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, '', 'item_attention', ?, 'open', ?, ?, ?, 'person')`,
      )
      .run(
        attentionEntryId,
        assistant.id,
        assistant.id,
        workspace.id,
        attentionKey,
        JSON.stringify({
          source: "item_attention",
          key: attentionKey,
          eventId: attentionKey,
          rule: "dispatch_cancelled",
          title: texts.cancelled,
          excerpt:
            "A dispatched step was cancelled before any session took it, and nothing moved since. Its follower was told and it is still not back on track.",
          context: texts.cancelled,
          waitItemId: ids.cancelled,
          occurrences: 1,
        }),
        now,
        now,
      );
    // An answer the person has not read, with nothing running: their turn.
    database
      .prepare(
        `INSERT INTO pa_item_answers (assistant_id, item_id, answer_at, seen_at) VALUES (?, ?, ?, ?)`,
      )
      .run(assistant.id, ids.unread, now, yesterday);
  } finally {
    database.close();
  }

  // The production projection says what the page must show.
  const listed = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/items?view=open&limit=200",
  );
  const byId = new Map(listed.items.map((entry) => [entry.id, entry]));
  const reasons = Object.fromEntries(
    Object.entries(ids).map(([key, id]) => [key, byId.get(id)?.activity]),
  );
  assert.equal(
    reasons.running?.reason,
    "holder_running",
    `running: ${JSON.stringify(reasons)}`,
  );
  assert.equal(byId.get(ids.running).holder?.status, "running");
  assert.equal(reasons.cancelled?.reason, "dispatch_cancelled");
  assert.equal(reasons.unread?.reason, "unread_answer");
  assert.equal(reasons.quiet?.tier, "quiet");

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1600, height: 1000 });
  try {
    await checkPinnedList(stack, page, screenshots);
    await checkConsistency(stack, page, holder, screenshots);
  } finally {
    await page.setViewportSize(viewport);
    await home.cancel(holder.id).catch(() => undefined);
  }
  console.log(
    "✔ item-activity: needs-you pinned first; list, header, Sessions and footer agree while the holder runs; an attention entry is answered once, in its notice",
  );
}

async function checkPinnedList(stack, page, screenshots) {
  await page.goto(`${stack.base}/items`);
  const pinned = page.locator('section[data-pinned="needs-you"]');
  await waitOrExplain(page, pinned, "the Needs you group shows");
  assert.equal(await pinned.getAttribute("aria-label"), "Needs you");
  // It is the first group, above the days.
  assert.equal(
    await pinned.evaluate((section) => section.previousElementSibling),
    null,
  );
  assert.ok(
    await pinned.evaluate(
      (section) => section.nextElementSibling?.tagName === "SECTION",
    ),
    "the days follow it",
  );
  const pinnedTitles = await pinned
    .locator("button[title]")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("title")));
  assert.deepEqual(
    pinnedTitles.filter((title) => Object.values(texts).includes(title)),
    [texts.unread, texts.cancelled],
    "its turn first, then what went wrong",
  );
  const cancelled = pinned.locator(`button[title="${texts.cancelled}"]`);
  await cancelled.getByText("Step cancelled").waitFor();
  const unread = pinned.locator(`button[title="${texts.unread}"]`);
  await unread.locator("[data-unread-reply]").waitFor();

  const running = page.locator(`button[title="${texts.running}"]`);
  assert.equal(
    await running.evaluate(
      (row) => row.closest("section")?.getAttribute("data-pinned") ?? "",
    ),
    "",
    "running work needs nothing from the person",
  );
  await running.locator("em").getByText("Working", { exact: true }).waitFor();
  await running
    .locator("xpath=preceding-sibling::*[1]")
    .locator("[data-running]")
    .waitFor();
  const quiet = page.locator(`button[title="${texts.quiet}"]`);
  await quiet.getByText("Not started").waitFor();
  assert.doesNotMatch(
    await page.locator("main").innerText(),
    /nothing running/i,
  );
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({
      path: join(screenshots, "item-activity-pinned-list.png"),
      fullPage: true,
    });
  }
}

async function checkConsistency(stack, page, holder, screenshots) {
  await page.goto(`${stack.base}/items/${ids.running}`);
  const article = page.getByRole("article", { name: "Details" });
  const status = article.locator("header [data-activity]");
  await waitOrExplain(
    page,
    status.getByText("Working", { exact: true }),
    "the header says the holder works",
  );
  assert.equal(await status.getAttribute("data-activity"), "holder_running");
  const holderRow = article.locator(`a[href^="/chats/${holder.id}"]`);
  await waitOrExplain(page, holderRow, "the Sessions panel lists the holder");
  await holderRow.getByText("Following session").waitFor();
  await holderRow.getByText(/In progress/).waitFor();
  await holderRow.locator("[data-running]").waitFor();
  assert.doesNotMatch(await holderRow.innerText(), /Idle/);
  const chat = page.locator('[aria-label="Item conversation"]');
  await waitOrExplain(
    page,
    chat.getByText("Working on it…").first(),
    "the conversation footer says it works",
  );
  const row = page.locator(`button[title="${texts.running}"]`);
  await row.locator("em").getByText("Working", { exact: true }).waitFor();
  if (screenshots) {
    await page.screenshot({
      path: join(screenshots, "item-activity-consistency.png"),
      fullPage: true,
    });
  }

  // The step cancelled before it ran: the notice explains, its row shows it.
  await page.goto(`${stack.base}/items/${ids.cancelled}`);
  const notice = page.locator('[data-attention="dispatch_cancelled"]');
  await waitOrExplain(page, notice, "the cancelled step needs a look");
  await notice.getByText(/cancelled before it ran/).waitFor();
  await notice
    .getByRole("button", { name: "Ask the assistant to continue" })
    .waitFor();
  await page
    .locator('[data-operation="paop_web_e2e_activity"]')
    .getByText("Step rotate-certs")
    .waitFor();
  // Its Needs-you entry shows only inside the notice, and is answered there.
  assert.equal(await page.locator("[data-attention]").count(), 1);
  assert.equal(
    await page
      .getByRole("article", { name: "Details" })
      .locator('[aria-label="Needs you"]')
      .count(),
    0,
    "no second Needs-you bar for the attention entry",
  );
  await notice.getByRole("button", { name: "Reply…" }).click();
  const reply = notice.locator("textarea");
  await reply.fill("Rotate them after the release instead.");
  await notice.getByRole("button", { name: "Send" }).click();
  // The answer goes to a new item conversation, which takes the item up:
  // the notice leaves and the conversation shows the person's answer.
  await waitOrExplain(
    page,
    page.getByText(/^You answered /).first(),
    "the conversation shows the answer",
  );
  await notice.waitFor({ state: "detached" });
  const database = new DatabaseSync(stack.database, { readOnly: true });
  let entry;
  try {
    database.exec("PRAGMA busy_timeout=5000");
    entry = database
      .prepare("SELECT state, outcome FROM pending_items WHERE id = ?")
      .get(attentionEntryId);
  } finally {
    database.close();
  }
  assert.deepEqual(
    { state: entry?.state, outcome: entry?.outcome },
    { state: "done", outcome: "person_answered" },
    "the reply answers the attention entry",
  );
  if (screenshots) {
    await page.screenshot({
      path: join(screenshots, "item-activity-dispatch-cancelled.png"),
      fullPage: true,
    });
  }
}
