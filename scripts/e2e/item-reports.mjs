import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// PA-36 / DEV-424: a report an item made for the person shows in the
// Assistant home at its time, signed with the item; the person's reply goes
// to the item's conversation quoting the report, and the home says so. The
// item's own conversation shows the report too.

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

const itemId = "pai_web_e2e_report";
const reportId = "pie_web_e2e_report";
const itemTitle = "汇报：整理三家供应商的报价对比";
const note = [
  "三家报价已经整理完：A 家总价最低但交付周期要六周，B 家贵 8% 但两周内能交付并含一年维护，C 家报价缺少运维部分，需要补问。",
  "我的建议是选 B：周期和维护更符合这次上线时间。需要你决定是否接受多出的 8% 预算；如果不接受，我会去和 A 家谈能否压缩到四周。",
  "对比表和原始报价都在下面的文档里。",
].join("\n\n");

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemReports(stack, page, assistant, screenshots) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "the reporting item needs a project workspace");
  const before = new Date(Date.now() - 120_000).toISOString();
  const at = new Date(Date.now() - 60_000).toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
         (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, '', '', ?, 'assistant')`,
      )
      .run(
        itemId,
        assistant.id,
        assistant.id,
        itemTitle,
        workspace.id,
        before,
        at,
        JSON.stringify({ mode: "execute", progress: "review" }),
      );
    database
      .prepare(
        `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'assistant', 'report', ?)`,
      )
      .run(
        reportId,
        assistant.id,
        assistant.id,
        itemId,
        at,
        JSON.stringify({
          note,
          refs: [
            {
              kind: "url",
              ref: "https://example.invalid/quotes",
              label: "报价对比表",
            },
          ],
          deliveredTo: "home",
        }),
      );
  } finally {
    database.close();
  }

  const listed = await stack.ownerRequest(
    "GET",
    `/api/assistants/${assistant.id}/home-reports`,
  );
  const seeded = listed.reports.find((report) => report.id === reportId);
  assert.equal(seeded?.itemTitle, itemTitle, "the home reads the report");
  assert.equal(seeded?.replies, undefined, "no reply yet");

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${stack.base}/assistants/${assistant.id}`);
    const report = page.locator(`[data-item-report="${reportId}"]`);
    await waitOrExplain(page, report, `the home report at ${width}px`);
    await report.getByRole("link", { name: itemTitle }).waitFor();
    await report
      .getByRole("group", { name: "Documents" })
      .getByText("报价对比表")
      .waitFor();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 1, `no horizontal overflow at ${width}px`);
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await report.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(screenshots, `item-report-home-${width}.png`),
      });
    }
  }

  // The reply goes to the item's conversation, quoting the report.
  const report = page.locator(`[data-item-report="${reportId}"]`);
  await report
    .getByRole("button", { name: `Reply to the report from ${itemTitle}` })
    .click();
  const field = report.getByRole("textbox", {
    name: "Your reply, sent to the item's conversation",
  });
  await field.waitFor();
  await field.fill("接受 B 家，预算我来批。");
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/inbox"),
    { timeout: 30_000 },
  );
  await field.press("Control+Enter");
  const response = await sent;
  assert.ok(response.ok(), `the reply was accepted (${response.status()})`);
  const body = response.request().postDataJSON();
  assert.equal(body.itemId, itemId, "the reply goes to the item");
  assert.equal(body.annotations?.[0]?.sourceEventId, reportId);
  assert.match(body.text, /接受 B 家/);
  await field.waitFor({ state: "hidden" });
  await waitOrExplain(
    page,
    report.locator("[data-report-replied]"),
    "the replied row under the report",
  );
  await report
    .locator("[data-report-replied]")
    .getByRole("link", { name: "Open conversation" })
    .waitFor();
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-report-home-replied.png"),
    });

  // The item's own conversation shows the report, unsigned, and the reply.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items/${itemId}`);
  const inItem = page.locator(`[data-item-report="${reportId}"]`);
  await waitOrExplain(page, inItem, "the report in the item's conversation");
  await inItem.getByText("Report to you").waitFor();
  assert.equal(
    await inItem.getByRole("button", { name: /^Reply to the report/ }).count(),
    0,
    "the item's own conversation needs no reply button",
  );
  await waitOrExplain(
    page,
    page.getByText("接受 B 家，预算我来批。").first(),
    "the reply in the item's conversation",
  );
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-report-item.png"),
    });

  // A report made in a turn the person started is said by that turn's shown
  // reply: the item's conversation marks it, the text one click away.
  let replyTurn;
  for (let attempt = 0; attempt < 60 && !replyTurn; attempt += 1) {
    const entries = await stack.ownerRequest(
      "GET",
      `/api/assistants/${assistant.id}/inbox?itemId=${itemId}&limit=20`,
    );
    const entry = (
      Array.isArray(entries) ? entries : (entries.entries ?? [])
    ).find((candidate) => String(candidate.text ?? "").includes("接受 B 家"));
    if (entry?.sessionId && entry?.inputId) replyTurn = entry;
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(replyTurn, "the reply ran as a turn of the item's conversation");
  const markedId = "pie_web_e2e_report_marked";
  const markedNote = "已按你的批复选定 B 家，合同草稿明天发你。";
  const marked = new DatabaseSync(stack.database);
  try {
    marked.exec("PRAGMA busy_timeout=5000");
    marked
      .prepare(
        `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'assistant', 'report', ?)`,
      )
      .run(
        markedId,
        assistant.id,
        assistant.id,
        itemId,
        new Date().toISOString(),
        JSON.stringify({
          note: markedNote,
          deliveredTo: "home",
          sessionId: replyTurn.sessionId,
          inputId: replyTurn.inputId,
        }),
      );
  } finally {
    marked.close();
  }
  await page.reload();
  const marker = page.locator(
    `[data-item-report="${markedId}"][data-report-compact]`,
  );
  await waitOrExplain(page, marker, "the marker of the person turn's report");
  await marker
    .getByRole("link", { name: "See it on the Assistant home" })
    .waitFor();
  assert.equal(
    await marker.getByText(markedNote).count(),
    0,
    "the marker does not repeat the report",
  );
  const toggle = marker.getByRole("button", { name: "Reported to you" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.press("Enter");
  await marker.getByText(markedNote).waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(
    await page
      .locator(`[data-item-report="${reportId}"]:not([data-report-compact])`)
      .count(),
    1,
    "a report no shown reply carries stays in full",
  );
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-report-item-marker.png"),
    });

  // A report the home made itself (it closed the item in the person's own
  // turn) is said by that turn's reply on the home: a marker there too.
  const homeAsk = "这件事你直接结项吧。";
  await stack.ownerRequest("POST", `/api/assistants/${assistant.id}/inbox`, {
    messageId: "web-e2e-home-closes-item",
    text: homeAsk,
  });
  let homeTurn;
  for (let attempt = 0; attempt < 60 && !homeTurn; attempt += 1) {
    const entries = await stack.ownerRequest(
      "GET",
      `/api/assistants/${assistant.id}/inbox?limit=20`,
    );
    const entry = (
      Array.isArray(entries) ? entries : (entries.entries ?? [])
    ).find((candidate) => candidate.text === homeAsk);
    if (entry?.sessionId && entry?.inputId) homeTurn = entry;
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(homeTurn, "the home message ran as a home turn");
  const homeMarkedId = "pie_web_e2e_report_home_marked";
  const homeNote = "已结项：B 家合同已签，归档在共享盘。";
  const homeMarked = new DatabaseSync(stack.database);
  try {
    homeMarked.exec("PRAGMA busy_timeout=5000");
    homeMarked
      .prepare(
        `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'assistant', 'report', ?)`,
      )
      .run(
        homeMarkedId,
        assistant.id,
        assistant.id,
        itemId,
        new Date().toISOString(),
        JSON.stringify({
          note: homeNote,
          deliveredTo: "home",
          sessionId: homeTurn.sessionId,
          inputId: homeTurn.inputId,
        }),
      );
  } finally {
    homeMarked.close();
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${stack.base}/assistants/${assistant.id}`);
    const homeMarker = page.locator(
      `[data-item-report="${homeMarkedId}"][data-report-compact]`,
    );
    await waitOrExplain(
      page,
      homeMarker,
      `the home's own report as a marker at ${width}px`,
    );
    assert.equal(
      await homeMarker.getByText(homeNote).count(),
      0,
      "the home marker does not repeat the reply",
    );
    assert.equal(
      await homeMarker.getByRole("link", { name: /Assistant home/ }).count(),
      0,
      "the home marker does not point at the home",
    );
    assert.equal(
      await page
        .locator(`[data-item-report="${reportId}"]:not([data-report-compact])`)
        .count(),
      1,
      "the item conversation's report stays in full on the home",
    );
    if (screenshots) {
      await homeMarker.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(screenshots, `item-report-home-marker-${width}.png`),
      });
    }
  }

  // PA-37: Foundry's own notices are messages of the home too: a reminder
  // signed with its item (a reply goes to the item), and the daily digest,
  // about no item (no link, no reply).
  const reminderId = "pie_web_e2e_foundry_reminder";
  const digestId = "pie_web_e2e_foundry_digest";
  const noticeAt = new Date().toISOString();
  const notices = new DatabaseSync(stack.database);
  try {
    notices.exec("PRAGMA busy_timeout=5000");
    const insert = notices.prepare(
      `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'foundry', 'report', ?)`,
    );
    insert.run(
      reminderId,
      assistant.id,
      assistant.id,
      itemId,
      noticeAt,
      JSON.stringify({
        note: `到点提醒（10:00）：“${itemTitle}”（原定时间：今天上午）`,
        notice: "reminder",
        deliveredTo: "home",
      }),
    );
    insert.run(
      digestId,
      assistant.id,
      assistant.id,
      "",
      noticeAt,
      JSON.stringify({
        note: [
          "进行中的事项（2）：",
          `- ${itemTitle}`,
          "- 预订下周的牙医",
          "",
          "过去一天结束的事项（1）：",
          "- 续签护照",
        ].join("\n"),
        notice: "digest",
        deliveredTo: "home",
      }),
    );
  } finally {
    notices.close();
  }
  const listedNotices = await stack.ownerRequest(
    "GET",
    `/api/assistants/${assistant.id}/home-reports`,
  );
  const byId = new Map(listedNotices.reports.map((entry) => [entry.id, entry]));
  assert.equal(byId.get(reminderId)?.author, "foundry");
  assert.equal(byId.get(reminderId)?.notice, "reminder");
  assert.equal(byId.get(digestId)?.itemId, "", "the digest is about no item");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${stack.base}/assistants/${assistant.id}`);
    const reminder = page.locator(
      `[data-item-report="${reminderId}"][data-report-author="foundry"]`,
    );
    await waitOrExplain(
      page,
      reminder,
      `the reminder on the home at ${width}px`,
    );
    await reminder.getByText("Foundry · Reminder").waitFor();
    await reminder.getByRole("link", { name: itemTitle }).waitFor();
    await reminder
      .getByRole("button", { name: `Reply to the report from ${itemTitle}` })
      .waitFor();
    const digest = page.locator(
      `[data-item-report="${digestId}"][data-report-notice="digest"]`,
    );
    await waitOrExplain(page, digest, `the digest on the home at ${width}px`);
    await digest.getByText("Foundry · Daily digest").waitFor();
    assert.equal(await digest.getByRole("link").count(), 0, "no item link");
    assert.equal(
      await digest.getByRole("button", { name: /^Reply/ }).count(),
      0,
      "the digest takes no reply",
    );
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 1, `no horizontal overflow at ${width}px`);
    if (screenshots) {
      await digest.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(screenshots, `foundry-notices-home-${width}.png`),
      });
    }
  }
  console.log(
    "✔ item-reports: a home report shows signed at 1280/390, its reply reaches the item's conversation quoting it, the item shows the report, and a report its own conversation's turn made is a marker that expands, in the item and on the home; Foundry's reminder and daily digest show on the home as Foundry's",
  );
  await checkHomePredictability(stack, page, assistant, workspace, screenshots);
}

/** Inbox entries as the list endpoint answers them. */
function inboxEntries(entries) {
  return Array.isArray(entries) ? entries : (entries.entries ?? []);
}

/** A Foundry tool called as an agent session does, with its own token. */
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
  return { failed: Boolean(body.error || body.result?.isError), text };
}

/** The assistant's open items that run now, as the home counts them. */
async function runningItemCount(stack, assistant) {
  const listed = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/items?view=open&limit=200",
  );
  return listed.items.filter(
    (item) =>
      item.assistantId === assistant.id &&
      item.owner !== "person" &&
      item.activity?.tier === "running",
  ).length;
}

async function shoot(page, screenshots, name, width) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, `${name}-${width}.png`) });
}

async function setTheme(page, colorScheme) {
  await page.emulateMedia({ colorScheme });
  await page.evaluate((theme) => {
    for (const element of document.querySelectorAll("[data-theme]"))
      element.dataset.theme = theme;
  }, colorScheme);
}

// PA-40: the home is predictable from structured facts. While it is not
// working itself it says how much delegated work it follows, and that opens
// the items list; an item's card under the person's message says what runs
// on it and since when, and that the person will hear here; the home's own
// helper runs under the message it came from; an item's question is asked
// in the home conversation with its answer controls, and the Needs you page
// links to it there; a delivered deliverable is a report like any; a
// helper's report folds into one row while the home's reply stays.
async function checkHomePredictability(
  stack,
  page,
  assistant,
  workspace,
  screenshots,
) {
  // The home's turn runs a while (the stand-in runtime sleeps on
  // "sleep N"), long enough to start its own helper as an agent does.
  const ask =
    "sleep 20 — 把 Redis 迁移指南按评审意见改完，顺便查一下上周的告警。";
  await stack.ownerRequest("POST", `/api/assistants/${assistant.id}/inbox`, {
    messageId: "web-e2e-home-predictability",
    text: ask,
  });
  let source;
  for (let attempt = 0; attempt < 60 && !source; attempt += 1) {
    const entry = inboxEntries(
      await stack.ownerRequest(
        "GET",
        `/api/assistants/${assistant.id}/inbox?limit=20`,
      ),
    ).find((candidate) => candidate.text === ask);
    if (entry?.sessionId && entry?.inputId) source = entry;
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(source, "the home message ran as a home turn");
  const home = stack.sessionClient(assistant.workspaceId);
  await home.running(source.sessionId);
  const token = randomBytes(32).toString("hex");
  const tokens = new DatabaseSync(stack.database);
  try {
    tokens.exec("PRAGMA busy_timeout=5000");
    const issued = new Date().toISOString();
    tokens
      .prepare(
        `INSERT INTO session_tokens (token_hash, session_id, lease_id, created_at, last_used_at, expires_at)
         VALUES (?, ?, '', ?, ?, ?)`,
      )
      .run(
        createHash("sha256").update(token).digest("hex"),
        source.sessionId,
        issued,
        issued,
        new Date(Date.now() + 60 * 60_000).toISOString(),
      );
  } finally {
    tokens.close();
  }
  const titles = {
    running: "Redis 迁移指南：按评审意见修订并补回滚步骤",
    asks: "确认迁移的上线窗口",
    itemHelper: "按评审意见改迁移指南",
    homeHelper: "查一下上周的告警",
  };
  // The home's own helper, on no item: it ends soon and reports back.
  const created = await mcpTool(stack, token, "create_session", {
    prompt: "sleep 90 — 查一下上周的告警，列出需要跟进的几条。",
    title: titles.homeHelper,
    profileId: stack.profile,
  });
  assert.ok(!created.failed, `create_session from the home: ${created.text}`);
  let homeHelper;
  const children = new DatabaseSync(stack.database);
  try {
    children.exec("PRAGMA busy_timeout=5000");
    homeHelper = children
      .prepare(
        "SELECT id FROM agent_sessions WHERE parent_session_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(source.sessionId);
    assert.ok(homeHelper?.id, "the home's helper session exists");
    // The assistant follows it as a task (create_session records one; a
    // build that does not gets one here, as the overview lists it).
    const task = children
      .prepare("SELECT id FROM pa_tasks WHERE session_id = ?")
      .get(homeHelper.id);
    if (!task) {
      const at = new Date().toISOString();
      children
        .prepare(
          `INSERT INTO pa_tasks (id, user_id, assistant_id, conversation_session_id, session_id, workspace_id, title, status,
            read_only, created_at, updated_at, item_id)
           VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, ?, ?, 'running', 0, ?, ?, '')`,
        )
        .run(
          "pat_web_e2e_pa40_home",
          assistant.id,
          assistant.id,
          source.sessionId,
          homeHelper.id,
          assistant.workspaceId,
          titles.homeHelper,
          at,
          at,
        );
    }
  } finally {
    children.close();
  }
  const helpers = stack.sessionClient(assistant.workspaceId);
  await helpers.running(homeHelper.id);
  await home.settle(source.sessionId);
  const project = stack.sessionClient(workspace.id);
  // The item's helper runs long.
  const itemHelper = await project.start(
    "sleep 300 — 按评审意见改迁移指南，补上回滚步骤",
  );
  await project.running(itemHelper.id);

  const ids = {
    running: "pai_web_e2e_pa40_running",
    asks: "pai_web_e2e_pa40_asks",
    question: "pnd_web_e2e_pa40_question",
    delivered: "pie_web_e2e_pa40_delivered",
  };
  const before = new Date(Date.parse(source.createdAt) + 1_000).toISOString();
  const now = new Date().toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const addItem = database.prepare(
      `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner,
        source_session_id, source_input_id, source_inbox_id, origin_json)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, '', '', ?, 'assistant', ?, ?, ?, ?)`,
    );
    const origin = JSON.stringify({ kind: "web", sessionId: source.sessionId });
    addItem.run(
      ids.running,
      assistant.id,
      assistant.id,
      titles.running,
      workspace.id,
      before,
      now,
      JSON.stringify({
        mode: "execute",
        progress: "working",
        nextAction: "等助手会话改完后复核回滚步骤",
        deliverables: [
          {
            id: "d1",
            text: "修订后的迁移指南",
            state: "delivered",
            conclusion:
              "迁移指南已按评审意见修订，回滚步骤和验证命令都补上了。",
          },
          { id: "d2", text: "上线检查清单", state: "in_progress" },
        ],
      }),
      source.sessionId,
      source.inputId,
      source.id,
      origin,
    );
    addItem.run(
      ids.asks,
      assistant.id,
      assistant.id,
      titles.asks,
      workspace.id,
      before,
      now,
      JSON.stringify({ mode: "execute", progress: "working" }),
      source.sessionId,
      source.inputId,
      source.id,
      origin,
    );
    const addTask = database.prepare(
      `INSERT INTO pa_tasks (id, user_id, assistant_id, conversation_session_id, session_id, workspace_id, title, status,
        read_only, created_at, updated_at, item_id)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?)`,
    );
    addTask.run(
      "pat_web_e2e_pa40_item",
      assistant.id,
      assistant.id,
      source.sessionId,
      itemHelper.id,
      workspace.id,
      titles.itemHelper,
      before,
      before,
      ids.running,
    );
    database
      .prepare(
        `INSERT INTO pending_items
        (id, user_id, assistant_id, workspace_id, session_id, source, item_key,
         state, payload_json, created_at, updated_at)
        VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?),
                ?, ?, ?, 'assistant_question', ?, 'open', ?, ?, ?)`,
      )
      .run(
        ids.question,
        assistant.id,
        assistant.id,
        assistant.workspaceId,
        source.sessionId,
        ids.question,
        JSON.stringify({
          key: ids.question,
          source: "assistant_question",
          title: "迁移放在哪个窗口上线？",
          excerpt: "迁移放在哪个窗口上线？",
          context: "周四晚流量最低，但周五有发布冻结。",
          workspaceId: assistant.workspaceId,
          sessionId: source.sessionId,
          waitItemId: ids.asks,
          occurrences: 1,
          questions: [
            {
              title: "迁移放在哪个窗口上线？",
              header: "窗口",
              options: ["周四 22:00（推荐）", "下周一 07:00"],
            },
          ],
        }),
        now,
        now,
      );
    // The deliverable handed over is reported like any result (PA-40).
    database
      .prepare(
        `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
         VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'assistant', 'report', ?)`,
      )
      .run(
        ids.delivered,
        assistant.id,
        assistant.id,
        ids.running,
        now,
        JSON.stringify({
          note: "迁移指南已按评审意见修订，回滚步骤和验证命令都补上了。",
          deliverableId: "d1",
          deliveredTo: "home",
        }),
      );
  } finally {
    database.close();
  }

  const listed = await stack.ownerRequest(
    "GET",
    "/api/personal-agent/items?view=open&limit=200",
  );
  const byId = new Map(listed.items.map((entry) => [entry.id, entry]));
  assert.equal(
    byId.get(ids.running)?.activity?.reason,
    "helper_running",
    `the item runs: ${JSON.stringify(byId.get(ids.running)?.activity)}`,
  );
  assert.equal(byId.get(ids.running)?.activity?.sessionId, itemHelper.id);
  assert.ok(byId.get(ids.asks)?.needsYou?.length, "the question waits");
  const following = (await runningItemCount(stack, assistant)) + 1;

  const question = page.locator(`[data-home-question="${ids.question}"]`);
  const card = page.locator(
    `[data-handoff-kind="tracked_item"]:has(a[title="${titles.running}"])`,
  );
  const homeRun = page.locator('[data-handoff-kind="helper_run"]', {
    hasText: titles.homeHelper,
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${stack.base}/assistants/${assistant.id}`);
    const status = page.locator(`[data-home-following="${following}"]`);
    await waitOrExplain(page, status, `the following status at ${width}px`);
    assert.equal(
      (await status.innerText()).trim(),
      `Following ${following}`,
      "the header says how much it follows",
    );
    await waitOrExplain(page, card, `the running item's card at ${width}px`);
    const running = card.locator("[data-running-row]");
    await running.getByText(`Running: ${titles.itemHelper}`).waitFor();
    assert.match(
      await running.innerText(),
      /\d+\s*(s|m|h)/,
      "the card says how long it has run",
    );
    await card
      .locator("[data-item-promise]")
      .getByText(
        "You'll hear here when it's done, delivered, or needs your decision",
      )
      .waitFor();
    await waitOrExplain(page, homeRun, `the home helper's row at ${width}px`);
    await homeRun.getByText(`Running: ${titles.homeHelper}`).waitFor();
    await waitOrExplain(page, question, `the item's question at ${width}px`);
    await question.getByText("Question from").waitFor();
    await question.getByRole("link", { name: titles.asks }).waitFor();
    await question.getByText("周四 22:00（推荐）").first().waitFor();
    assert.equal(
      await question.getByText("From", { exact: true }).count(),
      0,
      "the home asked it: the card does not name the home as its source",
    );
    const delivered = page.locator(`[data-item-report="${ids.delivered}"]`);
    await waitOrExplain(page, delivered, `the delivery report at ${width}px`);
    await delivered.getByRole("link", { name: titles.running }).waitFor();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 1, `no horizontal overflow at ${width}px`);
    await card.scrollIntoViewIfNeeded();
    await shoot(page, screenshots, "home-following", width);
    await question.scrollIntoViewIfNeeded();
    await shoot(page, screenshots, "home-question", width);
    if (width === 1280) {
      await setTheme(page, "dark");
      await card.scrollIntoViewIfNeeded();
      await shoot(page, screenshots, "home-following-dark", width);
      await question.scrollIntoViewIfNeeded();
      await shoot(page, screenshots, "home-question-dark", width);
      await setTheme(page, "light");
    }
  }

  // The status opens the items list.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page
    .getByRole("button", { name: /^Following \d+ pieces? of work/ })
    .click();
  await page.waitForURL((url) => url.pathname === "/items");

  // Needs you links the question to where it is asked.
  await page.goto(`${stack.base}/pending`);
  const link = page.locator("[data-home-question-link]").first();
  await waitOrExplain(page, link, "the Needs you link to the home");
  assert.equal(
    await link.getAttribute("href"),
    `/assistants/${assistant.id}?message=pending%3A${ids.question}`,
  );
  await shoot(page, screenshots, "pending-home-link", 1280);
  await link.click();
  await page.waitForURL((url) => url.pathname.startsWith("/assistants/"));
  await waitOrExplain(page, question, "the linked question on the home");
  await page.waitForFunction(
    (id) => {
      const element = document.querySelector(`[data-home-question="${id}"]`);
      if (!element) return false;
      const box = element.getBoundingClientRect();
      return box.bottom > 0 && box.top < window.innerHeight;
    },
    ids.question,
    { timeout: 15_000 },
  );
  await page.waitForURL((url) => !url.searchParams.has("message"), {
    timeout: 15_000,
  });

  // The home's helper ends and reports to the home: one folded row naming
  // it, a way into its chat, and the home's reply in full.
  await helpers.settle(homeHelper.id, 180_000);
  const folded = page.locator(`[data-helper-report="${homeHelper.id}"]`);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await page.goto(`${stack.base}/assistants/${assistant.id}`);
    try {
      await folded.waitFor({ timeout: 20_000 });
      break;
    } catch {
      if (attempt === 5)
        await waitOrExplain(page, folded, "the helper's folded report", 1);
    }
  }
  await folded.getByText(`${titles.homeHelper} finished`).waitFor();
  await folded.getByRole("button", { name: `View ${titles.homeHelper}` });
  assert.equal(
    await homeRun.count(),
    0,
    "a helper that ended no longer runs under its message",
  );
  await folded.scrollIntoViewIfNeeded();
  await shoot(page, screenshots, "home-helper-report", 1280);
  await page.setViewportSize({ width: 390, height: 900 });
  await folded.scrollIntoViewIfNeeded();
  await shoot(page, screenshots, "home-helper-report", 390);
  await page.setViewportSize({ width: 1280, height: 900 });
  await project.cancel(itemHelper.id).catch(() => undefined);
  console.log(
    "✔ home-predictability: the header follows delegated work and opens the items list; an item's card shows what runs and since when, and promises news only where its reports come; the home's own helper runs under its message and its report folds into one row; an item's question is asked on the home with its controls, linked from Needs you; a delivered deliverable is a report",
  );
}
