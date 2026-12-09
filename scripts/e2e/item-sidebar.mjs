import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemSidebar(stack, page, assistant, screenshots) {
  const id = "pai_web_e2e_deliverables";
  const viewport = page.viewportSize();
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "item sidebar needs a project workspace");
  const client = stack.sessionClient(workspace.id);
  const session = await client.start("抽奖、实物及下游测试链路盘点");
  const holder = await client.start("跟进会话", {
    model: "opus",
    claudeEffort: "high",
  });
  await client.settle(holder.id);
  await client.settle(session.id);
  const now = new Date().toISOString();
  const hourAgo = new Date(Date.now() - 65 * 60 * 1000).toISOString();
  const decision =
    "NDB 只读权限提单、王英豪 binlog 合并沟通、抽奖三人群路线对齐";
  const questions = [
    {
      title: decision,
      header: "NDB 只读权限",
      options: ["先提单", "一起提交"],
    },
    {
      title: "是否合并 binlog 的沟通线程？",
      header: "binlog",
      options: ["合并", "分别沟通"],
    },
    {
      title: "何时对齐抽奖三人群路线？",
      header: "路线对齐",
      options: ["今天", "等审批之后"],
    },
  ];
  const itemTitle = "project_a 抽奖、实物及下游测试链路接入";
  const writeRequest = (db, requestId, source, title, at, fields) => {
    db.prepare(
      `INSERT INTO pending_items
        (id, user_id, assistant_id, workspace_id, session_id, source, item_key,
         state, payload_json, created_at, updated_at)
        VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?),
                ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    ).run(
      requestId,
      assistant.id,
      assistant.id,
      workspace.id,
      session.id,
      source,
      requestId,
      JSON.stringify({
        key: requestId,
        source,
        title,
        excerpt: title,
        workspaceId: workspace.id,
        sessionId: session.id,
        waitItemId: id,
        occurrences: 1,
        ...fields,
      }),
      at,
      at,
    );
  };
  const summary = [
    "### 抽奖、实物与下游测试链路",
    "抽奖与实物链路均已完成资源和权限盘点。接下来要提 NDB 只读权限单、协调 binlog 采集，并核对下游测试环境。",
    "",
    "- **只读权限**：按环境区分 NDB 实例、库表与权限范围，审批通过后才启动采集。",
    "- **测试链路**：在平台侧实测 BMQ DBusProto，并留存消息样本和下游读回结果。",
    "",
    "### 核验与回滚",
    "在 PPE 记录变更前后的采集进度与读回结果。出现异常时保留原采集配置及对照日志，完成后汇总测试证据。",
    "",
    `链路盘点来源：${session.id}`,
  ].join("\n");
  const plan = {
    mode: "record",
    progress: "working",
    nextAction:
      "你答复后立即提单、发消息，并做平台侧 BMQ DBusProto 实测。完成后把结果与测试数据写回交付清单。",
    outcome:
      "抽奖、实物两条链路在 PPE 端到端打通，下游平台能读到对账数据集并据此复核测试结果",
    deliverables: [
      {
        id: "d1",
        text: "盘清抽奖、实物链路每一跳的资源、schema、ACL 与阻塞点",
        doneWhen: [
          "- 报告列出两条链路的资源清单和当前权限",
          "- 每一跳标出阻塞点和负责人",
          "- 预检全程只读，不改动线上配置",
        ].join("\n"),
        state: "delivered",
        deliveredAt: now,
        confirmedAt: now,
        acceptedAt: now,
        conclusion:
          "盘点两条链路的实例、数据表和下游权限。11 项依赖已登记，预检全程保持只读。",
        verification: {
          verdict: "passed",
          method: "逐项核对只读查询、权限记录和链路对照表。",
          conclusion: "资源归属、schema 和访问权限与盘点报告一致。",
          verifierSessionId: session.id,
          at: now,
        },
        refs: [{ kind: "session", ref: session.id, label: "链路盘点会话" }],
      },
      {
        id: "d2",
        text: "接通 NDB 只读权限与 binlog，核对抽奖测试数据",
        doneWhen: "测试环境采集有读回记录，权限与审批单一致",
        confirmedAt: now,
        deliveredAt: now,
        conclusion:
          "已接通测试 binlog，并留存抽奖消息样本、采集日志和下游回读结果。",
        verification: {
          verdict: "uncertain",
          method: "复核采集日志与下游数据集。",
          conclusion: "抽奖消息已读回，实物链路仍需要业务侧复核。",
          verifierSessionId: session.id,
          at: now,
        },
        state: "delivered",
      },
      {
        id: "d3",
        text: "对齐抽奖三人群路线并核对实物测试环境的账号权限",
        doneWhen: "路线与账号权限由业务方确认，保留可追溯记录",
        note: [
          "需要你确认 NDB 只读权限单的提交范围。",
          "先对齐抽奖和实物链路的环境差异。",
          "审批后记录生效时间，再复核下游接收记录。",
          "如果数据量不符，先检查采集覆盖范围。",
        ].join("\n"),
        confirmedAt: now,
        state: "in_progress",
      },
      {
        id: "d4",
        text: "平台侧 BMQ DBusProto 实测并留存读回证据",
        doneWhen: "保留消息样本、发送日志和下游读回结果",
        state: "planned",
        updatedAt: now,
        createdAt: now,
        createdBy: { kind: "session", sessionId: session.id },
      },
    ],
  };
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, source_session_id, home_workspace_id, created_at, updated_at, quote, summary, plan_json)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        assistant.id,
        assistant.id,
        itemTitle,
        session.id,
        workspace.id,
        hourAgo,
        hourAgo,
        "先盘点抽奖、实物和下游测试链路。确认 NDB 权限、binlog 沟通和抽奖三人群路线后，推进平台侧实测。",
        summary,
        JSON.stringify(plan),
      );
    database
      .prepare(
        "UPDATE pa_items SET holder_session_id = ?, owner = 'assistant' WHERE id = ?",
      )
      .run(holder.id, id);
    database
      .prepare(
        `INSERT INTO pa_item_helpers (session_id, assistant_id, item_id, created_at, status, ended_at)
      VALUES (?, ?, ?, ?, 'done', ?)`,
      )
      .run(session.id, assistant.id, id, now, now);
    database
      .prepare(
        `INSERT INTO pa_item_events (id, user_id, assistant_id, item_id, at, actor, kind, detail_json)
      VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, ?, 'assistant', 'summary_updated', ?)`,
      )
      .run(
        `${id}_notes`,
        assistant.id,
        assistant.id,
        id,
        now,
        JSON.stringify({ sessionId: session.id }),
      );
    writeRequest(
      database,
      "pnd_e2e_sidebar_questions",
      "assistant_question",
      decision,
      hourAgo,
      { questions },
    );
  } finally {
    database.close();
  }
  // Read both the request and its item association through the production projection.
  const pending = await stack.ownerRequest("GET", "/api/pending-items");
  assert.ok(pending.items.some((entry) => entry.itemId === id));
  const url = `${stack.base}/items/${id}`;
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(url);
  const article = page.getByRole("article", { name: "Details" });
  const deliverables = article.getByRole("region", { name: "Deliverables" });
  await deliverables.getByText("2 / 4").waitFor();
  const needsYou = article.getByRole("region", { name: "Needs you" });
  await needsYou.waitFor();
  assert.equal(await needsYou.getByRole("heading").count(), 0);
  assert.equal(
    await article.getByRole("button", { name: "All 1", exact: true }).count(),
    0,
  );
  await needsYou.getByText(/3 questions · Assistant asking/).waitFor();
  assert.equal(await needsYou.getByRole("link").count(), 0);
  assert.equal(
    await article
      .getByRole("region", { name: "Now" })
      .getByRole("button", { name: /Review/ })
      .count(),
    0,
  );
  assert.ok(
    await needsYou.evaluate(
      (bar) => bar.parentElement.firstElementChild === bar,
    ),
  );
  const header = article.locator(":scope > header");
  await header.getByRole("heading", { name: itemTitle }).waitFor();
  await header.locator("time").getByText(/1h$/).waitFor();
  assert.match(
    await header.locator("time").getAttribute("title"),
    /Created.+\nUpdated/,
  );
  const holderRow = article.getByRole("link").filter({
    has: page.getByText("Following session", { exact: true }),
  });
  await holderRow.getByText(/Idle · opus High/).waitFor();
  const review = needsYou.getByRole("button", { name: /^Review NDB/ });
  await review.press("Enter");
  const needsDialog = page.getByRole("dialog", { name: "Needs you" });
  await needsDialog.getByRole("link", { name: "View in Needs you" }).waitFor();
  const questionSource = needsDialog.getByRole("link", { name: /^From / });
  await questionSource.waitFor();
  assert.equal(
    new URL(await questionSource.getAttribute("href"), stack.base).pathname,
    `/chats/${session.id}`,
  );
  await page.keyboard.press("Escape");
  await needsDialog.waitFor({ state: "hidden" });
  const focused = page.locator(":focus");
  await review.and(focused).waitFor();
  const opener = deliverables.getByRole("button", { name: /盘清抽奖/ });
  assert.equal(
    await opener
      .locator("strong")
      .evaluate((title) => getComputedStyle(title).whiteSpace),
    "normal",
  );
  await opener.press("Enter");
  const pane = page.getByRole("region", { name: "Deliverables" });
  await pane.getByText("报告列出两条链路的资源清单和当前权限").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  const separator = page.getByRole("separator", { name: "Resize Details" });
  const width = (await pane.boundingBox()).width;
  await separator.press("End");
  assert.ok((await pane.boundingBox()).width > width);
  const pencil = pane.getByRole("button", {
    name: /^Edit deliverable: 盘清抽奖/,
  });
  await pencil.click();
  const standard = pane.getByRole("textbox", {
    name: "Done when",
    exact: true,
  });
  await standard.fill(" ");
  await standard.press("Control+Enter");
  await pane
    .getByText("Enter the deliverable and its done-when standard.")
    .waitFor();
  await standard.press("Escape");
  await pencil.and(focused).waitFor();

  await pane.getByRole("button", { name: "Close reading pane" }).click();
  await opener.and(focused).waitFor();

  let extraRequestAdded = false;
  const addApproval = async () => {
    if (extraRequestAdded) return;
    const database = new DatabaseSync(stack.database);
    try {
      database.exec("PRAGMA busy_timeout=5000");
      writeRequest(
        database,
        "pnd_e2e_sidebar_approval",
        "question",
        "批准只读权限并继续 BMQ DBusProto 实测？",
        new Date(Date.now() - 125 * 60 * 1000).toISOString(),
        { approval: true },
      );
    } finally {
      database.close();
    }
    extraRequestAdded = true;
    await page.reload();
  };

  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    for (const [requestCount, locale] of [
      ["one", "zh-CN"],
      ["one", "en"],
      ["several", "zh-CN"],
      ["several", "en"],
    ]) {
      if (requestCount === "several") await addApproval();
      const chinese = locale === "zh-CN";
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.goto(url);
      await page.getByRole("button", { name: /^(Language|语言)(:|$)/ }).click();
      const languageSaved = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === "/api/auth/me",
      );
      await page
        .getByRole("menuitemradio", {
          name: chinese ? "简体中文" : "English",
          exact: true,
        })
        .click();
      assert.ok((await languageSaved).ok());
      await page
        .locator(`html[lang="${locale}"]`)
        .waitFor({ state: "attached" });
      for (const width of [1600, 390]) {
        for (const theme of ["light", "dark"]) {
          await page.setViewportSize({
            width,
            height: width === 1600 ? 1000 : 844,
          });
          await page.goto(url);
          await page
            .getByRole("button", {
              name: chinese
                ? /切换到[浅深]色模式/
                : /^Switch to (light|dark) mode$/,
            })
            .waitFor();
          const themeButton = page.getByRole("button", {
            name:
              theme === "dark"
                ? chinese
                  ? "切换到深色模式"
                  : "Switch to dark mode"
                : chinese
                  ? "切换到浅色模式"
                  : "Switch to light mode",
          });
          if (
            (await page.locator("html").getAttribute("data-theme")) !== theme
          ) {
            await themeButton.click();
          }
          await page
            .locator(`html[data-theme="${theme}"]`)
            .waitFor({ state: "attached" });
          if (width === 390) {
            await page
              .getByRole("button", {
                name: chinese ? "详情" : "Details",
                exact: true,
              })
              .click();
          }
          const rail = page.getByRole("article", {
            name: chinese ? "详情" : "Details",
          });
          const label = chinese ? "交付" : "Deliverables";
          const deliveryRail = rail.getByRole("region", {
            name: label,
            exact: true,
          });
          await deliveryRail.getByText("2 / 4").waitFor();
          await page
            .locator(".fdy-skeleton:visible")
            .first()
            .waitFor({ state: "hidden" });
          await page.evaluate(() => document.fonts.ready);
          const shot = (surface) =>
            page.screenshot({
              animations: "disabled",
              path: join(
                screenshots,
                `${locale}-${width}-${theme}-${surface}.png`,
              ),
            });
          const bar = rail.getByRole("region", {
            name: chinese ? "等你处理" : "Needs you",
          });
          const action = chinese
            ? requestCount === "one"
              ? /^处理 NDB/
              : "查看"
            : requestCount === "one"
              ? /^Review NDB/
              : "View";
          await bar.getByRole("button", { name: action }).waitFor();
          await shot(`sidebar-${requestCount}`);
          const height = await rail.evaluate(
            (element) => element.getBoundingClientRect().height,
          );
          console.log(
            `item-sidebar-height ${requestCount} ${locale} ${width} ${theme} ${height}px`,
          );
          assert.ok(
            await rail.evaluate(
              (element) => element.scrollWidth <= element.clientWidth,
            ),
          );
          if (requestCount === "several") continue;
          const edit = deliveryRail.getByRole("button", {
            name: chinese ? "编辑" : "Edit",
            exact: true,
          });
          await edit.click();
          const reading = page
            .getByRole("region", { name: label, exact: true })
            .last();
          await reading
            .getByText(chinese ? "核验不确定" : "Verification uncertain")
            .first()
            .waitFor();
          await shot("deliverables");
          const pencil = reading.getByRole("button", {
            name: /^(编辑交付：|Edit deliverable: )对齐抽奖三人群/,
          });
          await pencil.click();
          const field = reading.getByRole("textbox", {
            name: chinese ? "交付内容" : "Deliverable",
            exact: true,
          });
          await field.waitFor();
          await reading.getByRole("form").scrollIntoViewIfNeeded();
          await shot("editor");
          await field.press("Escape");
          await field.waitFor({ state: "hidden" });
          assert.ok(
            await pencil.evaluate(
              (element) => element === document.activeElement,
            ),
          );
          const reject = reading.getByRole("button", {
            name: chinese ? "打回" : "Send back",
            exact: true,
          });
          await reject.click();
          const reason = reading.getByRole("textbox", {
            name: chinese ? /打回原因/ : /Reason for sending back/,
          });
          await reason.fill("请复查实物链路的读回记录，并把缺失样本补进报告。");
          await reading.getByRole("form").scrollIntoViewIfNeeded();
          await shot("rejection");
          await reason.press("Escape");
          await reason.waitFor({ state: "hidden" });
          assert.ok(
            await reject.evaluate(
              (element) => document.activeElement === element,
            ),
          );
          const back = page.getByRole("button", {
            name: chinese ? "返回事项详情" : "Back to item details",
          });
          await back.click();
          assert.ok(
            await edit.evaluate((button) => document.activeElement === button),
          );
          assert.ok(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth ===
                document.documentElement.clientWidth,
            ),
          );

          if (chinese) {
            await rail.getByRole("button", { name: /背景与原话/ }).click();
            const background = page.getByRole("region", {
              name: "背景与原话",
              exact: true,
            });
            await background
              .getByRole("heading", { name: "助理笔记" })
              .waitFor();
            for (const target of [
              background.locator("blockquote"),
              background.locator(".fdy-markdown p").first(),
            ]) {
              const measured = await target.evaluate((element) => {
                const { fontSize, lineHeight, textAlign } =
                  getComputedStyle(element);
                return {
                  fontSize,
                  lineHeight,
                  textAlign,
                  width: element.getBoundingClientRect().width,
                };
              });
              assert.equal(measured.fontSize, "14px");
              assert.equal(measured.lineHeight, "24.5px");
              assert.ok(["start", "left"].includes(measured.textAlign));
              assert.ok(measured.width <= 640);
            }
            await shot("reading");
          }
        }
      }
    }
    await page.evaluate(() => localStorage.removeItem("foundry.themeMode"));
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(url);
  await addApproval();
  const view = article.getByRole("button", { name: "View", exact: true });
  await article.getByText("2 requests need you").waitFor();
  await article.getByText(/3 questions · 1 approval · Oldest 2h/).waitFor();
  await view.press("Enter");
  await needsDialog.getByRole("button", { name: /^批准只读权限/ }).click();
  const backToRequests = needsDialog.getByRole("button", {
    name: "Back to requests",
  });
  await backToRequests.waitFor();
  await backToRequests.click();
  await needsDialog.getByRole("button", { name: /^NDB/ }).waitFor();
  await page.keyboard.press("Escape");
  await needsDialog.waitFor({ state: "hidden" });
  await view.and(focused).waitFor();
  await page
    .getByRole("region", { name: "Deliverables" })
    .getByRole("button", { name: "Edit", exact: true })
    .click();
  const reviewPane = page.getByRole("region", { name: "Deliverables" });
  const actionResponse = (action) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(
          `/items/${id}/deliverables/${action}`,
        ),
    );
  const legacyDraft = reviewPane.locator("article").filter({
    has: page.getByRole("heading", { name: /平台侧 BMQ DBusProto 实测/ }),
  });
  assert.equal(
    await reviewPane.getByRole("button", { name: /Confirm/ }).count(),
    0,
    "no confirmation step",
  );
  await legacyDraft.getByRole("button", { name: /More actions/ }).click();
  await page.getByRole("menuitem", { name: "Drop" }).waitFor();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  const messages = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.endsWith("/inbox")
    )
      messages.push(request.postDataJSON());
  });

  const progress = reviewPane.getByRole("button", {
    name: /^Edit deliverable: 对齐抽奖三人群/,
  });
  await progress.click();
  const note = reviewPane.getByRole("textbox", {
    name: "Progress",
    exact: true,
  });
  const originalHeight = (await note.boundingBox()).height;
  await note.fill(
    [
      "需要你确认 NDB 只读权限单的提交范围。",
      "先对齐抽奖和实物链路的环境差异。",
      "审批后记录生效时间，再复核下游接收记录。",
      "如果数据量不符，先检查采集覆盖范围。",
      "权限单批下来后，同步更新风险清单。",
      "最后把读回样本附到报告里。",
    ].join("\n"),
  );
  assert.ok(
    (await note.boundingBox()).height > originalHeight,
    "textarea grows with its content",
  );
  assert.equal(await reviewPane.getByRole("form").count(), 1);
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.endsWith(`/items/${id}`),
  );
  await note.press("Control+Enter");
  const saved = await response;
  assert.ok(saved.ok(), `deliverable save responded with ${saved.status()}`);
  assert.deepEqual(
    saved
      .request()
      .postDataJSON()
      .plan.deliverables.map(({ id }) => id),
    ["d1", "d2", "d3", "d4"],
  );
  await reviewPane.getByText(/同步更新风险清单/).waitFor();
  await progress.and(focused).waitFor();

  const card = reviewPane
    .locator("article")
    .filter({ has: page.getByRole("heading", { name: /接通 NDB/ }) });
  await card
    .getByText("Acceptance records the current verification status.")
    .waitFor();
  await card.getByRole("button", { name: "Send back", exact: true }).click();
  const reason = card.getByRole("textbox", { name: /Reason for sending back/ });
  const rejectionText = "请复查实物链路的读回记录，并把缺失样本补进报告。";
  await reason.fill(rejectionText);
  const rejected = actionResponse("reject");
  await card.getByRole("button", { name: "Send back", exact: true }).click();
  assert.ok((await rejected).ok());
  await card.getByText("In progress", { exact: true }).waitFor();
  await card.getByText(rejectionText, { exact: false }).waitFor();

  await card.getByRole("button", { name: /^Edit deliverable:/ }).click();
  const revise = reviewPane.getByRole("form", { name: "Edit deliverables" });
  await revise.getByText("Delivered", { exact: true }).click();
  await revise.getByRole("button", { name: "Save", exact: true }).click();
  const accept = card.getByRole("button", { name: "Accept", exact: true });
  await accept.waitFor();
  const accepted = actionResponse("accept");
  await accept.click();
  assert.ok((await accepted).ok());
  await card.getByText(/Accepted by you/).waitFor();
  assert.equal(
    await card.getByRole("button", { name: "Accept", exact: true }).count(),
    0,
  );
  await reviewPane.getByText(/3 changes saved/).waitFor();
  assert.equal(messages.length, 0, "no message per card");
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/inbox"),
  );
  await reviewPane.getByRole("button", { name: "Send now" }).click();
  assert.ok((await sent).ok());
  await reviewPane.getByText("Sent 3 changes to the assistant").waitFor();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].itemId, id);
  assert.match(messages[0].text, new RegExp(rejectionText));
  assert.match(messages[0].text, /同步更新风险清单/);

  await reviewPane.getByRole("button", { name: "Close reading pane" }).click();
  const detail = page.getByRole("article", { name: "Details" });
  await detail.getByRole("button", { name: /More actions for/ }).click();
  await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  const doneDialog = page.getByRole("dialog", {
    name: "Mark item done with unfinished deliverables?",
  });
  await doneDialog.getByText(/平台侧 BMQ DBusProto 实测/).waitFor();
  await doneDialog.getByText(/对齐抽奖三人群/).waitFor();
  const done = doneDialog.getByRole("button", {
    name: "Mark done",
    exact: true,
  });
  assert.ok(await done.isDisabled());
  await doneDialog
    .getByRole("textbox", { name: "Reason for closing now" })
    .fill("剩余两项会在平台侧测试时单独跟进。");
  const closed = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.endsWith(`/items/${id}`) &&
      response.request().postDataJSON()?.status === "done",
  );
  await done.click();
  const closeResponse = await closed;
  assert.ok(
    closeResponse.ok(),
    `completion returned ${closeResponse.status()}`,
  );
  assert.equal((await closeResponse.json()).status, "done");
  try {
    await doneDialog.waitFor({ state: "hidden" });
  } catch (error) {
    throw new Error(
      `completion dialog remained open: ${await doneDialog.innerText()}`,
      {
        cause: error,
      },
    );
  }

  await detail.getByRole("button", { name: /^Activity/ }).click();
  const history = page.getByRole("region", {
    name: "Activity history",
    exact: true,
  });
  await history
    .getByText("Deliverable accepted · Verification out of date")
    .waitFor();
  await history.getByText("剩余两项会在平台侧测试时单独跟进。").waitFor();

  await page.setViewportSize(viewport);
  console.log(
    "✔ item-sidebar: inline editing and focus, no confirmation step, rejection and edits sent as one message, person acceptance, and completion with a reason",
  );
}
