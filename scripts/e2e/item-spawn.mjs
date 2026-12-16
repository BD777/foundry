import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// DEV-422 B4: an item's conversation starts a new item at the person's
// request (2026-12-16, 「抽卡策略对齐」 follow-up #5). The conversation calls
// update_list add through /api/mcp with its own session token, as an agent
// does; the parent's history then says "Started item …" linking to the new
// item, whose history says "Started from …" linking back.

const parentId = "pai_web_e2e_spawn_parent";
const parentTitle = "抽卡策略对齐";
const childTitle = "Compare the pity counters across pools";

async function mcpTool(stack, token, name, args) {
  const response = await fetch(new URL("/api/mcp", stack.base), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await response.json();
  const text =
    (body.result?.content ?? []).map((part) => part.text).join("") ||
    body.error?.message ||
    "";
  return { failed: Boolean(body.error || body.result?.isError), text, body };
}

async function openHistory(page) {
  await page
    .getByRole("button", { name: /^Activity history/ })
    .first()
    .click();
}

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemSpawn(stack, page, assistant, screenshots) {
  const home = stack.sessionClient(assistant.workspaceId);
  const conversation = await home.start(
    "sleep 120 — Open a new item for follow-up #5: compare the pity counters across pools",
  );
  await home.running(conversation.id);
  const now = new Date().toISOString();
  const token = randomBytes(32).toString("hex");
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
         (id, user_id, assistant_id, text, status, created_at, updated_at, quote, owner)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, 'assistant')`,
      )
      .run(
        parentId,
        assistant.id,
        assistant.id,
        parentTitle,
        now,
        now,
        parentTitle,
      );
    // The running turn is the parent item's own conversation.
    database
      .prepare(
        `INSERT INTO pa_inbox (id, user_id, assistant_id, channel, message_id, text, status, revision,
          input_id, session_id, created_at, updated_at, item_id)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, 'web', ?, ?, 'delivered', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        "inbox_web_e2e_spawn",
        assistant.id,
        assistant.id,
        "message_web_e2e_spawn",
        "Open a new item for follow-up #5",
        conversation.input?.id ?? "input_web_e2e_spawn",
        conversation.id,
        now,
        now,
        parentId,
      );
    // The conversation's own session token, as its runtime holds one.
    const expires = new Date(Date.now() + 60 * 60_000).toISOString();
    database
      .prepare(
        `INSERT INTO session_tokens (token_hash, session_id, lease_id, created_at, last_used_at, expires_at)
         VALUES (?, ?, '', ?, ?, ?)`,
      )
      .run(
        createHash("sha256").update(token).digest("hex"),
        conversation.id,
        now,
        now,
        expires,
      );
  } finally {
    database.close();
  }

  const add = await mcpTool(stack, token, "update_list", {
    op: "add",
    item: {
      text: childTitle,
      quote: "compare the pity counters across pools",
      owner: "assistant",
      intentKey: "follow-up-5",
      summary: "From 抽卡策略对齐, follow-up #5: the pools differ in pity.",
    },
  });
  assert.ok(
    !add.failed,
    `update_list add from the item's conversation: ${add.text}`,
  );
  const childId = add.text.match(/\/items\/(pai_[A-Za-z0-9_]+)/)?.[1];
  assert.ok(childId, `no link to the new item in ${add.text}`);
  const other = await mcpTool(stack, token, "update_list", {
    op: "update",
    item: { id: childId, summary: "taken over" },
  });
  assert.ok(
    other.failed && other.text.includes("follows only item"),
    `the parent's conversation changed the new item: ${other.text}`,
  );
  const read = await mcpTool(stack, token, "read_list", { id: childId });
  assert.ok(
    !read.failed && read.text.includes(parentId),
    `read_list by id: ${read.text}`,
  );

  const detail = (id) =>
    stack.ownerRequest("GET", `/api/personal-agent/items/${id}`);
  const parent = await detail(parentId);
  const spawned = parent.events.filter((e) => e.kind === "spawned_item");
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].detail.relatedItemId, childId);
  const child = await detail(childId);
  assert.equal(child.item.origin?.fromItemId, parentId);
  assert.ok(
    child.events.some(
      (e) => e.kind === "spawned_from" && e.detail.relatedItemId === parentId,
    ),
    "the new item's history names the item it came from",
  );

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items/${parentId}`, {
    waitUntil: "domcontentloaded",
  });
  await openHistory(page);
  // The history line and the conversation's source row may both link it.
  const toChildLinks = page.getByRole("link", {
    name: childTitle,
    exact: true,
  });
  const toChild = toChildLinks.first();
  await toChild.waitFor({ timeout: 15_000 });
  for (const href of await toChildLinks.evaluateAll((links) =>
    links.map((link) => link.getAttribute("href")),
  ))
    assert.equal(href, `/items/${childId}`);
  await page.getByText(`Started item ${childTitle}`, { exact: true }).waitFor();
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, "item-spawn-parent.png") });
  }
  await toChild.click();
  await page.waitForURL((url) => url.pathname === `/items/${childId}`);
  await openHistory(page);
  // The history line and the conversation's source row may both link it.
  const toParentLinks = page.getByRole("link", {
    name: parentTitle,
    exact: true,
  });
  const toParent = toParentLinks.first();
  await toParent.waitFor({ timeout: 15_000 });
  for (const href of await toParentLinks.evaluateAll((links) =>
    links.map((link) => link.getAttribute("href")),
  ))
    assert.equal(href, `/items/${parentId}`);
  await page
    .getByText(`Started from ${parentTitle}`, { exact: true })
    .waitFor();
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, "item-spawn-child.png") });
  }
  await home.cancel(conversation.id).catch(() => {});
  console.log(
    "✔ item-spawn: an item's conversation started a new item; both histories link each other and the parent's conversation cannot act on it",
  );
}
