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
  console.log(
    "✔ item-reports: a home report shows signed at 1280/390, its reply reaches the item's conversation quoting it, and the item shows the report",
  );
}
