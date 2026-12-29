import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const reviewNote =
  '新用户前 14 天免费不限次数，之后每月 10 次；Pro 每月 300 次。沙盒账号可直接购买测试。\n\nNew installs get unlimited recognition for 14 days, then 10 free recognitions a month; Blinklet Pro raises this to 300 a month. To test with a sandbox account: Settings › Recognition › Subscribe to Blinklet Pro (or tap "Get Pro" when the free recognitions run out). Manual entry works without any purchase.';

const writes = [
  {
    id: "pap_e2e_write_monthly",
    subscription: "6837957460",
    purpose: "Blinklet Pro monthly: update the review note",
    replay: false,
  },
  {
    id: "pap_e2e_write_yearly",
    subscription: "6837957313",
    purpose: "Blinklet Pro yearly: update the review note",
    // The hermetic Server has no connector account to send through, so this
    // write is allowed and then reports that it could not be sent.
    replay: true,
  },
  {
    id: "pap_e2e_write_lifetime",
    subscription: "6837957999",
    purpose: "Blinklet Pro lifetime: update the review note",
    replay: false,
  },
];

/**
 * Called by the hermetic web suite (DEV-412): several connector writes of one
 * purpose are one Needs you card, answered write by write, each with its own
 * outcome. Writes the Server finds as pending proposals become items on read.
 */
export async function checkConnectorWriteSet(
  stack,
  page,
  assistant,
  screenshots,
) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "connector write set needs a project workspace");
  const session = await stack
    .sessionClient(workspace.id)
    .start("Blinklet 订阅审核备注");
  const now = Date.now();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    writes.forEach((write, index) => {
      const body = JSON.stringify(
        {
          data: {
            attributes: { reviewNote },
            id: write.subscription,
            type: "subscriptions",
          },
        },
        null,
        2,
      );
      const spec = {
        accountId: "xacc_e2e_asc",
        accountName: "Canwen Deng 团队密钥",
        connector: "appstoreconnect",
        risk: "commerce_write",
        method: "PATCH",
        path: `/api/connectors/appstoreconnect/gateway/v1/subscriptions/${write.subscription}`,
        bodyDigest: `digest-${index}`,
        body: Buffer.from(body).toString("base64"),
        fingerprint: `fingerprint-${index}`,
        summary: write.purpose,
        replay: write.replay,
        purpose: write.purpose,
        group: "review-notes",
      };
      database
        .prepare(
          `INSERT INTO pa_proposals
            (id, user_id, assistant_id, session_id, kind, workspace_id, spec_json, summary, status, created_at, expires_at)
           VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'connector_write', ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          write.id,
          assistant.id,
          assistant.id,
          session.id,
          workspace.id,
          JSON.stringify(spec),
          write.purpose,
          new Date(now + index * 1000).toISOString(),
          new Date(now + 24 * 3600 * 1000).toISOString(),
        );
    });
  } finally {
    database.close();
  }

  const viewport = page.viewportSize();
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const shoot = async (name) => {
    if (!screenshots) return;
    for (const [width, height] of [
      [1280, 900],
      [390, 844],
    ]) {
      for (const colorScheme of ["light", "dark"]) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme });
        await page.evaluate((theme) => {
          for (const element of document.querySelectorAll("[data-theme]"))
            element.dataset.theme = theme;
        }, colorScheme);
        await page.waitForTimeout(250);
        await page.screenshot({
          path: join(screenshots, `${name}-${width}-${colorScheme}.png`),
          fullPage: true,
        });
      }
    }
    await page.setViewportSize(viewport ?? { width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      for (const element of document.querySelectorAll("[data-theme]"))
        element.dataset.theme = "light";
    });
  };

  await page.goto(`${stack.base}/pending`, { waitUntil: "domcontentloaded" });
  const card = page.locator('[data-source="connector_write"]');
  await card.waitFor({ timeout: 20_000 });
  assert.equal(await card.count(), 1, "three writes of one group are one card");
  await card.getByText("Allow these 3 writes?").waitFor();
  const rows = card.locator("li[data-write-id]");
  assert.equal(await rows.count(), 3);
  for (const write of writes) await card.getByText(write.purpose).waitFor();
  assert.equal(
    await card.locator("details[open]").count(),
    0,
    "each write's request details wait behind a closed disclosure",
  );
  assert.equal(await card.locator("details").count(), 3);
  await card.getByRole("button", { name: "Allow all 3" }).waitFor();
  await shoot("write-set-open");

  const decide = (id) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/${id}/decide`),
    );
  const itemIdOf = async (row) => {
    const items = await stack.ownerRequest("GET", "/api/pending-items");
    const purpose = (await row.locator("strong").innerText()).trim();
    return items.items.find(
      (entry) => entry.connectorWrite?.purpose === purpose,
    ).id;
  };

  // Partial answer: the yearly write is allowed and fails on its own (no
  // connector account here); the monthly one keeps waiting.
  const rowOf = (write) => rows.filter({ hasText: write.purpose });
  const yearly = rowOf(writes[1]);
  const yearlyId = await itemIdOf(yearly);
  const answered = decide(yearlyId);
  await yearly.getByRole("button", { name: "Allow", exact: true }).click();
  assert.ok((await answered).ok());
  await yearly
    .getByText(/Allowed, but not sent: the account is gone/)
    .waitFor();
  assert.equal(
    await rowOf(writes[0])
      .getByRole("button", { name: "Allow", exact: true })
      .count(),
    1,
  );
  await card.getByRole("button", { name: "Allow all 2" }).waitFor();
  await card.getByText("1 of 3 decided", { exact: true }).waitFor();
  await shoot("write-set-partial");

  // The Server holds the answered write with its group: a fresh read of the
  // page (a reload, another tab, the phone) shows the same partial state.
  await page.reload({ waitUntil: "domcontentloaded" });
  await card.getByText("1 of 3 decided", { exact: true }).waitFor({
    timeout: 20_000,
  });
  assert.equal(await card.locator("li[data-write-id]").count(), 3);
  await yearly
    .getByText(/Allowed, but not sent: the account is gone/)
    .waitFor();

  // Don't allow the lifetime write; allow the monthly one.
  const lifetime = rowOf(writes[2]);
  await lifetime.getByRole("button", { name: "Don't allow" }).click();
  await lifetime.getByText("Not allowed — nothing was sent").waitFor();
  const monthly = rowOf(writes[0]);
  await monthly.getByRole("button", { name: "Allow", exact: true }).click();
  await monthly.getByText("Allowed — the assistant will resend it").waitFor();
  await card.getByText("3 writes decided").waitFor();
  assert.equal(await card.locator("time").count(), 0, "no expiry once decided");
  assert.equal(await card.getAttribute("data-state"), "done");
  // The decided writes are not counted: none is open in the list, and the
  // page's count is the list's (other requests may come and go meanwhile).
  const countDeadline = Date.now() + 30_000;
  for (;;) {
    const listed = await stack.ownerRequest("GET", "/api/pending-items");
    assert.equal(
      listed.items.filter(
        (entry) => entry.source === "connector_write" && entry.state === "open",
      ).length,
      0,
      "a decided write is still open in the list",
    );
    const shown = Number(
      (
        await page
          .getByText(/Open · \d+/)
          .first()
          .innerText()
      ).match(/\d+/)[0],
    );
    if (shown === listed.open) break;
    assert.ok(
      Date.now() < countDeadline,
      `the page counts ${shown} open, the list ${listed.open}`,
    );
    await page.waitForTimeout(1000);
  }
  await shoot("write-set-answered");

  const database2 = new DatabaseSync(stack.database);
  try {
    database2.exec("PRAGMA busy_timeout=5000");
    const status = Object.fromEntries(
      database2
        .prepare(
          `SELECT id, status, error FROM pa_proposals WHERE id LIKE 'pap_e2e_write_%'`,
        )
        .all()
        .map((row) => [row.id, [row.status, row.error]]),
    );
    assert.equal(status.pap_e2e_write_monthly[0], "accepted");
    assert.equal(status.pap_e2e_write_yearly[0], "failed");
    assert.match(status.pap_e2e_write_yearly[1], /account is gone/);
    assert.equal(status.pap_e2e_write_lifetime[0], "declined");
  } finally {
    database2.close();
  }
  console.log(
    "✔ connector-write-set: one card for one group, partial answers, each write's own outcome",
  );
}
