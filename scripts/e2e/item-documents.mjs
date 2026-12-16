import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// DEV-419: an item's documents are readable where the person decides. A
// follower in the assistant's workspace delivered files a helper wrote in the
// project, with legacy refs that name no workspace; the page must place them
// in the project, label them, preview them from the device, and the item's
// question card must show its background whole and point to the documents.

/** Called by the hermetic web suite with its disposable server and signed-in page. */
async function waitOrExplain(page, locator, what) {
  try {
    await locator.waitFor({ timeout: 30_000 });
  } catch (error) {
    const text = await page.locator("body").innerText();
    throw new Error(
      `${what}: ${error.message}\n--- page text ---\n${text.slice(0, 3000)}`,
    );
  }
}

export async function checkItemDocuments(stack, page, assistant, screenshots) {
  const id = "pai_web_e2e_documents";
  const plainId = "pai_web_e2e_documents_plain";
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "item documents need a project workspace");
  const client = stack.sessionClient(workspace.id);
  const helper = await client.start("梳理全量 DB dump 入 Hive 方案");
  await client.settle(helper.id);

  const folder = join(stack.workspace, "recon", "_work", "hive_audit");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "SUMMARY.md"),
    [
      "# 全量 DB dump 入 Hive 梳理",
      "",
      "## 结论",
      "",
      "离线走华北6 落表并同步华北1，实时继续走华北1 消息队列。",
      "",
      "| 模块 | 现状 |",
      "| --- | --- |",
      "| 抽奖 | 待确认 |",
    ].join("\n"),
  );
  await writeFile(
    join(folder, "MSG_DRAFTS.md"),
    "# 待发消息草稿\n\n全部未发，等你看过再定。\n",
  );

  const now = new Date().toISOString();
  const plan = {
    mode: "execute",
    progress: "review",
    nextAction: "你看过报告后，按消费方需求重整方案",
    deliverables: [
      {
        id: "d1",
        text: "全量 DB dump 入 Hive 的梳理报告",
        doneWhen: "- 核查相关群聊\n- 列出现状缺口",
        state: "delivered",
        deliveredAt: now,
        conclusion: "确认离线与实时两条链路的分工，列出四项前置条件。",
        refs: [
          { kind: "session", ref: helper.id, label: "梳理会话" },
          {
            kind: "file",
            ref: "recon/_work/hive_audit/SUMMARY.md",
            label: "最终梳理报告",
          },
        ],
      },
      {
        id: "d2",
        text: "待发沟通草稿",
        doneWhen: "- 草稿未发送",
        state: "delivered",
        deliveredAt: now,
        refs: [
          {
            kind: "file",
            ref: "recon/_work/hive_audit/MSG_DRAFTS.md",
            label: "5 条待发沟通草稿",
          },
        ],
      },
    ],
  };
  const background = [
    "梳理已完成（只读，未改在线文档、未发消息）。",
    "第一项：离线在华北6 落表并开自动同步到华北1，实时仍走华北1 消息队列。",
    "第二项：华北1 需要库管建同名库，并补报存储配额；表清单交数据平台升级。",
    "第三项：抽奖侧有五项细节待确认，草稿已备好但没有发送。",
    "第四项：两件急事——直连扫线上集群的配置建议先停，消息队列其实已上线。",
    "第五项：测试期可以共用测试资源，正式上线前再拆开。",
    "第六项：表清单升级不可回退，升级前要和数据平台确认。",
    "请先看报告再决定下面的问题。BACKGROUND-TAIL-VISIBLE",
  ].join("\n");
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, source_session_id, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 'assistant')`,
      )
      .run(
        id,
        assistant.id,
        assistant.id,
        "梳理全量 DB dump 入 Hive 方案",
        helper.id,
        workspace.id,
        now,
        now,
        "先梳理，涉及写他人文档的我 review 后推进。",
        "第一轮梳理已交付，等你 review。",
        JSON.stringify(plan),
      );
    database
      .prepare(
        `INSERT INTO pa_item_helpers (session_id, assistant_id, item_id, created_at, status, ended_at)
         VALUES (?, ?, ?, ?, 'done', ?)`,
      )
      .run(helper.id, assistant.id, id, now, now);
    database
      .prepare(
        `INSERT INTO pending_items
        (id, user_id, assistant_id, workspace_id, session_id, source, item_key,
         state, payload_json, created_at, updated_at)
        VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?),
                ?, ?, ?, 'assistant_question', ?, 'open', ?, ?, ?)`,
      )
      .run(
        "pnd_e2e_documents_question",
        assistant.id,
        assistant.id,
        workspace.id,
        helper.id,
        "pnd_e2e_documents_question",
        JSON.stringify({
          key: "pnd_e2e_documents_question",
          source: "assistant_question",
          title: "按推荐口径推进吗？",
          excerpt: "按推荐口径推进吗？",
          context: background,
          workspaceId: workspace.id,
          sessionId: helper.id,
          waitItemId: id,
          occurrences: 1,
          questions: [
            {
              title: "按推荐口径推进吗？",
              header: "方案口径",
              options: ["按推荐推进", "先看报告再定"],
            },
          ],
          refs: [
            {
              kind: "file",
              ref: "recon/_work/hive_audit/SUMMARY.md",
              label: "最终梳理报告",
              workspaceId: workspace.id,
            },
          ],
        }),
        now,
        now,
      );
    // A second item whose question has no documents: its card shows none.
    database
      .prepare(
        `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, source_session_id, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 'assistant')`,
      )
      .run(
        plainId,
        assistant.id,
        assistant.id,
        "选一个上线窗口",
        helper.id,
        workspace.id,
        now,
        now,
        "帮我定上线窗口。",
        "两个窗口的利弊已写在卡片里。",
        JSON.stringify({ mode: "execute", progress: "waiting" }),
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
        "pnd_e2e_documents_plain",
        assistant.id,
        assistant.id,
        workspace.id,
        helper.id,
        "pnd_e2e_documents_plain",
        JSON.stringify({
          key: "pnd_e2e_documents_plain",
          source: "assistant_question",
          title: "周二晚上还是周四早上上线？",
          excerpt: "周二晚上还是周四早上上线？",
          context:
            "周二晚上：流量低，但值班只有一人。周四早上：人手齐，但正赶上活动预热。PLAIN-CONTEXT-VISIBLE",
          workspaceId: workspace.id,
          sessionId: helper.id,
          waitItemId: plainId,
          occurrences: 1,
          questions: [
            {
              title: "周二晚上还是周四早上上线？",
              header: "上线窗口",
              options: ["周二晚上", "周四早上"],
            },
          ],
        }),
        now,
        now,
      );
  } finally {
    database.close();
  }

  // The production projection places the legacy refs in the project.
  const detail = await stack.ownerRequest(
    "GET",
    `/api/personal-agent/items/${id}`,
  );
  const files = detail.item.plan.deliverables
    .flatMap((d) => d.refs ?? [])
    .filter((ref) => ref.kind === "file");
  assert.equal(files.length, 2);
  for (const ref of files)
    assert.equal(ref.workspaceId, workspace.id, `${ref.ref} placed elsewhere`);

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${stack.base}/items/${id}`);
  const article = page.getByRole("article", { name: "Details" });
  const report = article.getByRole("button", { name: /最终梳理报告/ }).first();
  await report.waitFor();
  await article.getByRole("button", { name: /5 条待发沟通草稿/ }).waitFor();
  assert.equal(
    await article
      .getByText("recon/_work/hive_audit/SUMMARY.md", { exact: true })
      .count(),
    0,
    "a labelled file shows its path instead of its label",
  );
  await report.click();
  await waitOrExplain(
    page,
    page.getByRole("heading", { name: "全量 DB dump 入 Hive 梳理" }),
    "the file preview",
  );
  await page.getByText("离线走华北6 落表并同步华北1").waitFor();
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({
      path: join(screenshots, "item-documents-preview.png"),
    });
  }
  await page.keyboard.press("Escape");

  // A document opened from the deliverables tab closes back to the sidebar
  // with the pane's close button: no tab is left behind.
  const back = page.getByRole("button", { name: "Back to item details" });
  await article
    .getByRole("button", { name: /全量 DB dump 入 Hive 的梳理报告/ })
    .click();
  const tabPane = page
    .getByRole("region", { name: "Deliverables" })
    .filter({ has: back });
  await tabPane.waitFor();
  await tabPane
    .getByRole("button", { name: /最终梳理报告/ })
    .first()
    .click();
  const filePane = page.getByRole("region", { name: "最终梳理报告" });
  await waitOrExplain(
    page,
    filePane.getByRole("heading", { name: "全量 DB dump 入 Hive 梳理" }),
    "the file preview from the deliverables tab",
  );
  await filePane.getByRole("button", { name: "Back to item details" }).click();
  await tabPane.waitFor();
  await tabPane
    .getByRole("button", { name: /最终梳理报告/ })
    .first()
    .click();
  await filePane.getByRole("button", { name: "Close reading pane" }).click();
  await back.waitFor({ state: "detached" });
  await article.getByRole("button", { name: /5 条待发沟通草稿/ }).waitFor();

  // The card's background reads whole, and its document opens the preview.
  const needsYou = article.getByRole("region", { name: "Needs you" });
  await needsYou.waitFor();
  await needsYou
    .getByRole("button", { name: /^Review / })
    .first()
    .press("Enter");
  const dialog = page.getByRole("dialog", { name: "Needs you" });
  const tail = dialog.getByText(/BACKGROUND-TAIL-VISIBLE/);
  await tail.waitFor();
  // Laid out whole: the clamp around the background (if any) shows every
  // line, so its last line sits inside the clamp's visible box.
  const cut = await tail.evaluate((node) => {
    const clamp = node.closest('[class*="line-clamp-"]') ?? node;
    const box = clamp.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    const last = rects[rects.length - 1];
    return {
      overflow: clamp.scrollHeight - clamp.clientHeight,
      lastBottom: last ? last.bottom : Infinity,
      clampBottom: box.bottom,
    };
  });
  assert.ok(
    cut.overflow <= 1,
    `the background overflows its clamp by ${cut.overflow}px`,
  );
  assert.ok(
    cut.lastBottom <= cut.clampBottom + 1,
    `the background's last line (${cut.lastBottom}) is below the visible box (${cut.clampBottom})`,
  );
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-documents-card.png"),
    });
  await dialog.getByRole("button", { name: /最终梳理报告/ }).click();
  const preview = page.getByRole("dialog", { name: /最终梳理报告/ });
  await waitOrExplain(
    page,
    preview.getByRole("heading", { name: "全量 DB dump 入 Hive 梳理" }),
    "the file preview over the card",
  );
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-documents-card-preview.png"),
    });
  // Escape closes the preview alone, then the card.
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await dialog.getByText("按推荐口径推进吗？").first().waitFor();
  assert.ok(await dialog.isVisible(), "Escape on the preview closed the card");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // A card without documents shows its background and no documents row.
  await page.goto(`${stack.base}/items/${plainId}`);
  const plainNeeds = page
    .getByRole("article", { name: "Details" })
    .getByRole("region", { name: "Needs you" });
  await plainNeeds.waitFor();
  await plainNeeds
    .getByRole("button", { name: /^Review / })
    .first()
    .press("Enter");
  const plainDialog = page.getByRole("dialog", { name: "Needs you" });
  await plainDialog.getByText(/PLAIN-CONTEXT-VISIBLE/).waitFor();
  assert.equal(
    await plainDialog.getByRole("group", { name: "Read first" }).count(),
    0,
    "a card without documents shows a documents row",
  );
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "item-documents-plain-card.png"),
    });
  await page.keyboard.press("Escape");
  console.log(
    "✔ item-documents: legacy file refs placed in the project, labelled, previewed; a document closes back to its tab or the sidebar; card background whole, its document over the card, Escape closes one layer; a card without documents shows none",
  );
}
