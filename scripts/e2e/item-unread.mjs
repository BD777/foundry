import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// DEV-419: an item's conversation answer the person has not looked at shows
// on the item's row and on the Needs you page's unread view, unless a Needs
// you question on the item already stands for it; looking at the item clears
// it. A question card links the reply of the turn that asked it.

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

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemUnread(stack, page, assistant, screenshots) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "unread replies need a project workspace");
  const client = stack.sessionClient(workspace.id);
  const asker = await client.start("比较三种接入方案，给出推荐");
  const settled = await client.settle(asker.id);
  const askedInputId = settled.input?.id;
  assert.ok(askedInputId, "the asking turn has an input id");
  const reply = String(settled.response ?? "").trim();
  assert.ok(reply, "the asking turn answered");

  const now = new Date().toISOString();
  const before = new Date(Date.now() - 60_000).toISOString();
  const unreadId = "pai_web_e2e_unread_reply";
  const askedId = "pai_web_e2e_asked_reply";
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const addItem = database.prepare(
      `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, '', '', ?, 'assistant')`,
    );
    const plan = JSON.stringify({ mode: "execute", progress: "review" });
    addItem.run(
      unreadId,
      assistant.id,
      assistant.id,
      "未读回复：梳理消费方需求",
      workspace.id,
      before,
      before,
      plan,
    );
    addItem.run(
      askedId,
      assistant.id,
      assistant.id,
      "已有提问：选消息接入方案",
      workspace.id,
      before,
      before,
      plan,
    );
    const answers = database.prepare(
      `INSERT INTO pa_item_answers (assistant_id, item_id, answer_at, seen_at) VALUES (?, ?, ?, ?)`,
    );
    answers.run(assistant.id, unreadId, now, before);
    answers.run(assistant.id, askedId, now, before);
    database
      .prepare(
        `INSERT INTO pending_items
        (id, user_id, assistant_id, workspace_id, session_id, source, item_key,
         state, payload_json, created_at, updated_at)
        VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?),
                ?, ?, ?, 'assistant_question', ?, 'open', ?, ?, ?)`,
      )
      .run(
        "pnd_e2e_asked_reply",
        assistant.id,
        assistant.id,
        workspace.id,
        asker.id,
        "pnd_e2e_asked_reply",
        JSON.stringify({
          key: "pnd_e2e_asked_reply",
          source: "assistant_question",
          title: "选哪种接入方案？",
          excerpt: "选哪种接入方案？",
          context: "三种方案的利弊见这轮回复。",
          workspaceId: workspace.id,
          sessionId: asker.id,
          askedInputId,
          waitItemId: askedId,
          occurrences: 1,
          questions: [
            {
              title: "选哪种接入方案？",
              header: "方案",
              options: ["方案二（推荐）", "方案三"],
            },
          ],
        }),
        now,
        now,
      );
  } finally {
    database.close();
  }

  // The production projection: unread on both, the request on the second.
  const listed = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/items?view=open&limit=200",
  );
  const byId = new Map(listed.items.map((entry) => [entry.id, entry]));
  assert.equal(byId.get(unreadId)?.answerUnread, true);
  assert.equal(byId.get(askedId)?.answerUnread, true);
  assert.ok(byId.get(askedId)?.needsYou?.length, "the asked item has a card");

  await page.setViewportSize({ width: 1440, height: 900 });
  const itemRow = (text) => page.locator(`button[title="${text}"]`);
  await page.goto(`${stack.base}/items`);
  await waitOrExplain(
    page,
    itemRow("未读回复：梳理消费方需求"),
    "the unread item row",
  );
  assert.equal(
    await itemRow("未读回复：梳理消费方需求")
      .locator('[data-unread-reply="true"]')
      .count(),
    1,
    "the unread reply shows on its row",
  );
  assert.equal(
    await itemRow("已有提问：选消息接入方案")
      .locator('[data-unread-reply="true"]')
      .count(),
    0,
    "a card already stands for the asked item's reply",
  );

  const unreadView = async () => {
    await page.goto(`${stack.base}/pending`);
    const picker = page.getByRole("radio", { name: /^Unread chats/ });
    await waitOrExplain(page, picker, "the unread view");
    await picker.click();
  };
  await unreadView();
  const section = page.getByRole("region", { name: "Unread replies" });
  await waitOrExplain(page, section, "the unread replies section");
  await section.getByText("未读回复：梳理消费方需求").waitFor();
  assert.equal(await section.getByText("已有提问：选消息接入方案").count(), 0);
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({
      path: join(screenshots, "item-unread-pending.png"),
    });
  }

  // Looking at the item clears its unread reply, everywhere.
  const requests = [];
  const record = (request) => {
    if (request.url().includes("/api/personal-agent/items/"))
      requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  };
  page.on("request", record);
  const seen = page
    .waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/items/${unreadId}/seen`),
      { timeout: 30_000 },
    )
    .catch((error) => error);
  await section.getByText("未读回复：梳理消费方需求").click();
  await page.waitForURL(new RegExp(`/items/${unreadId}`));
  const response = await seen;
  page.off("request", record);
  if (response instanceof Error) {
    const text = await page.locator("body").innerText();
    throw new Error(
      `opening the item sent no seen mark: ${response.message}\nrequests: ${requests.join(", ")}\n--- page text ---\n${text.slice(0, 2000)}`,
    );
  }
  assert.equal(response.status(), 200, "the seen mark was accepted");
  const state = await stack.ownerRequest(
    "GET",
    `/api/personal-agent/items/${unreadId}`,
  );
  assert.ok(!state.item.answerUnread, "the item reads as seen");
  await page.goto(`${stack.base}/items`);
  await waitOrExplain(
    page,
    itemRow("未读回复：梳理消费方需求"),
    "the item row again",
  );
  await page.waitForFunction(
    (title) =>
      !document
        .querySelector(`button[title="${title}"]`)
        ?.querySelector('[data-unread-reply="true"]'),
    "未读回复：梳理消费方需求",
    { timeout: 15_000 },
  );
  await unreadView();
  await waitOrExplain(
    page,
    page.getByRole("region", { name: "Unread chats" }),
    "the unread view after the item was seen",
  );
  assert.equal(
    await page
      .getByRole("region", { name: "Unread replies" })
      .getByText("未读回复：梳理消费方需求")
      .count(),
    0,
    "the seen reply left the unread view",
  );

  // The card links the reply of the turn that asked it.
  // Wide enough for the details column beside the conversation.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items/${askedId}`);
  const article = page.getByRole("article", { name: "Details" });
  const needsYou = article.getByRole("region", { name: "Needs you" });
  await waitOrExplain(page, needsYou, "the asked item's Needs you");
  await needsYou
    .getByRole("button", { name: /^Review / })
    .first()
    .press("Enter");
  const cardDialog = page.getByRole("dialog", { name: "Needs you" });
  await waitOrExplain(page, cardDialog, "the card dialog");
  await cardDialog.getByRole("button", { name: "See the reply" }).click();
  const replyDialog = page.getByRole("dialog", {
    name: "The reply that came with this question",
  });
  await waitOrExplain(page, replyDialog, "the reply dialog");
  await replyDialog
    .getByText(
      reply
        .split("\n")
        .find((line) => line.trim())
        .trim()
        .slice(0, 20),
      { exact: false },
    )
    .first()
    .waitFor();
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-unread-card-reply.png"),
    });
  await page.keyboard.press("Escape");
  await replyDialog.waitFor({ state: "hidden" });
  assert.ok(await cardDialog.isVisible(), "Esc closed the card with the reply");
  await page.keyboard.press("Escape");
  await cardDialog.waitFor({ state: "hidden" });
  console.log(
    "✔ item-unread: unread reply on its row and in the unread view, not where a card stands for it, cleared by looking; card opens the asking turn's reply",
  );
}
