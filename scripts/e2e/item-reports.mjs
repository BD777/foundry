import assert from "node:assert/strict";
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
}
