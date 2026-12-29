import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { until } from "../lib/hermetic-stack.mjs";

// 2026-12-29 (PA-48 experiment): a chat that hands work to child sessions
// keeps the person's exchange readable. Its children are listed beside it and
// open there; a turn a child started is one row with the start of the answer;
// and what the person says to a child stays between the two: the chat that
// started it is not woken for it.

const titles = {
  queue: "消息队列扩容：核对分区数和带宽",
  drill: "演练剧本：任务回调与开关拦截",
  alerts: "对账告警：新增四条，调整一条阈值",
};
const asks = {
  start: "把下面三件事分给子会话去做",
  queue: "核对消息队列要不要扩容",
  drill: "写一份演练剧本",
  alerts: "补齐对账告警",
  person: "带宽填多少才够？",
  again: "再看一眼有没有误响",
};
const replies = {
  start: "好，三件事都分下去了，有结果我再告诉你。",
  queue: `**要扩，但比上次少。** 上次按每条 1 KB 估，这次实测压缩后约 150 字节。

| 队列 | 现在 | 要到 |
|---|---|---|
| 源头 5 个 | 32 分区 | 128 分区 |
| 机会 主、备 | 32 分区 | 64 分区 |

- 带宽：峰值约 320 MB/秒，现在的上限是 160，提单前要先加。
- 没验证的：扩分区时会漏读十几分钟，要挑没有压测的时候做。`,
  alerts: `告警都配好了，从平台读回核对过，到 12:05 没有一条误响。

1. 新开 4 条：缓存库用量、拒绝读写、转换服务崩溃、没有收到差异。
2. 改 1 条：发放失败改成超过 50 次并且失败率超过 0.1% 才报。`,
  onQueue: `**队列要扩，不过比上次估的少，等你点一张单。** 我核过它的实测数据，每条压缩后约 150 字节，和上次按 1 KB 估的差很多，所以机会那两个队列从 256 降到 64 分区就够。

先加带宽，再扩分区。加带宽的单已经试填过，按钮是亮的。`,
  onAlerts: `**告警那件结项了，不用你操作。** 新开 4 条，调整 1 条阈值，到 12:05 没有误响。`,
  person: `**填 320 MB/秒。** 峰值按每秒 186 万条、每条约 150 字节算是 279 MB/秒，再留一成多余量。`,
};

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
  assert.ok(
    !body.error && !body.result?.isError,
    `${name}: ${JSON.stringify(body).slice(0, 600)}`,
  );
}

function withDatabase(stack, use) {
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    return use(database);
  } finally {
    database.close();
  }
}

/** A token of the session's own, as its agent has for Foundry's tools. */
function sessionToken(stack, sessionId) {
  const token = randomBytes(32).toString("hex");
  const issued = new Date().toISOString();
  withDatabase(stack, (database) =>
    database
      .prepare(
        `INSERT INTO session_tokens (token_hash, session_id, lease_id, created_at, last_used_at, expires_at)
         VALUES (?, ?, '', ?, ?, ?)`,
      )
      .run(
        createHash("sha256").update(token).digest("hex"),
        sessionId,
        issued,
        issued,
        new Date(Date.now() + 3_600_000).toISOString(),
      ),
  );
  return token;
}

/** Called by the hermetic web suite with its disposable server and page. */
export async function checkChildChats(stack, page, project, screenshots) {
  try {
    await runChildChats(stack, page, project, screenshots);
  } catch (error) {
    if (screenshots)
      await page
        .screenshot({ path: join(screenshots, "child-chats-failed.png") })
        .catch(() => undefined);
    throw error;
  }
}

async function runChildChats(stack, page, project, screenshots) {
  writeFileSync(
    join(dirname(dirname(stack.claudeBin)), "replies.json"),
    JSON.stringify([
      // The parent's turns carry a child's title; a child's own do not.
      { match: `(${JSON.stringify(titles.queue)})`, reply: replies.onQueue },
      { match: `(${JSON.stringify(titles.alerts)})`, reply: replies.onAlerts },
      { match: asks.start, reply: replies.start, delaySeconds: 6 },
      { match: asks.person, reply: replies.person },
      { match: asks.again, reply: "又看了一小时，没有误响。" },
      { match: asks.queue, reply: replies.queue, delaySeconds: 10 },
      { match: asks.alerts, reply: replies.alerts, delaySeconds: 24 },
      { match: asks.drill, reply: "剧本写好了。", delaySeconds: 600 },
    ]),
  );
  const chats = stack.sessionClient(project.id);
  const parent = await chats.start(asks.start);
  await chats.running(parent.id);
  const token = sessionToken(stack, parent.id);
  for (const key of ["queue", "drill", "alerts"])
    await mcpTool(stack, token, "create_session", {
      prompt: asks[key],
      title: titles[key],
      profileId: stack.profile,
    });
  const children = Object.fromEntries(
    withDatabase(stack, (database) =>
      database
        .prepare(
          "SELECT id, json_extract(payload_json, '$.title') AS title FROM agent_sessions WHERE parent_session_id = ?",
        )
        .all(parent.id),
    ).map(({ id, title }) => [
      Object.keys(titles).find((key) => titles[key] === title),
      id,
    ]),
  );
  assert.equal(Object.keys(children).length, 3, JSON.stringify(children));

  await page.setViewportSize({ width: 1600, height: 960 });
  const url = `${stack.base}/chats/${parent.id}?workspace=${project.id}`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const list = page.locator("[data-child-chats]");
  await list.waitFor({ timeout: 30_000 });
  const row = (key) => list.locator(`[data-child-chat="${children[key]}"]`);
  await row("queue").waitFor();
  assert.equal(await list.locator("[data-child-chat]").count(), 3);

  // Both reports arrive on their own; each starts a turn of the parent's.
  await page
    .getByText("告警那件结项了，不用你操作。", { exact: true })
    .waitFor({ timeout: 90_000 });
  await chats.settle(parent.id);
  const queueTurn = page.locator('[data-source="report"]', {
    hasText: titles.queue,
  });
  const alertsTurn = page.locator('[data-source="report"]', {
    hasText: titles.alerts,
  });
  const openTurn = queueTurn.getByRole("button", { name: "Show turn" });
  await openTurn.waitFor();
  assert.match(
    await queueTurn.innerText(),
    /队列要扩，不过比上次估的少，等你点一张单。/,
    "the compact turn shows how its answer starts",
  );
  assert.equal(
    await page.getByText("先加带宽，再扩分区。").count(),
    0,
    "the rest of the compact turn is out of the way",
  );
  assert.equal(
    await alertsTurn.getByRole("button", { name: "Show turn" }).count(),
    0,
    "the latest turn stays whole",
  );
  await until(
    () =>
      Promise.all(
        ["queue", "drill"].map((key) => row(key).getAttribute("data-state")),
      ),
    ([queue, drill]) => queue === "unread" && drill === "running",
    15_000,
    "the list says what is new and what runs",
  );
  if (screenshots)
    await page.screenshot({ path: join(screenshots, "child-chats-list.png") });

  // In a transcript longer than its pane the row stays where it is; a short
  // one is laid out from the bottom, so what unfolds pushes it up.
  await page.setViewportSize({ width: 1600, height: 560 });
  await page.mouse.move(900, 200);
  await page.mouse.wheel(0, 120);
  // The click itself may scroll the button clear first: settle that before
  // measuring.
  await openTurn.click({ trial: true });
  await page.waitForTimeout(300);
  const before = [
    (await queueTurn.boundingBox()).y,
    (await openTurn.boundingBox()).y,
  ];
  await openTurn.click();
  await page.getByText("先加带宽，再扩分区。").waitFor();
  const closeTurn = queueTurn.getByRole("button", { name: "Hide turn" });
  await page.waitForTimeout(300);
  const after = [
    (await queueTurn.boundingBox()).y,
    (await closeTurn.boundingBox()).y,
  ];
  assert.ok(
    after.every((y, index) => Math.abs(y - before[index]) < 2),
    `the opened row and its button moved: ${before} -> ${after}`,
  );
  await page.setViewportSize({ width: 1600, height: 960 });
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "child-chats-turn-open.png"),
    });
  await closeTurn.click();
  await openTurn.waitFor();
  await until(
    () =>
      page
        .locator('[aria-label="Scroll to latest message"]')
        .first()
        .getAttribute("data-visible"),
    (visible) => visible !== "true",
    5_000,
    "a closed turn leaves the transcript at its latest message",
  );

  // A child opens beside its parent; the address and the tab stay the parent's.
  const tab = await page.title();
  await row("queue").click();
  const side = page.getByRole("complementary", { name: titles.queue });
  await side.getByText("峰值约 320 MB/秒").waitFor({ timeout: 30_000 });
  assert.ok(page.url().includes(`/chats/${parent.id}`), page.url());
  assert.equal(await page.title(), tab);
  assert.equal(
    await page.locator("textarea:visible:not([readonly])").count(),
    2,
    "both chats take messages",
  );

  // What the person asks the child is answered there, and only there.
  const parentTurns = (await chats.get(parent.id)).input.id;
  await side.locator("textarea:visible").fill(asks.person);
  await side
    .getByRole("button", { name: "Send chat message", exact: true })
    .click();
  await side.getByText("填 320 MB/秒。").waitFor({ timeout: 60_000 });
  await chats.settle(children.queue);
  const held = await until(
    () =>
      withDatabase(stack, (database) =>
        database
          .prepare(
            "SELECT delivery, state FROM session_inbox WHERE session_id = ? AND sender_session_id = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(parent.id, children.queue),
      ),
    (item) => item?.delivery === "next_turn",
    15_000,
    "the parent hears of it with its next turn",
  );
  assert.equal(held.state, "held");
  await page.waitForTimeout(4_000);
  const untouched = await chats.get(parent.id);
  assert.equal(untouched.input.id, parentTurns, "the parent was not woken");
  if (screenshots)
    await page.screenshot({ path: join(screenshots, "child-chats-side.png") });

  // The title switches to a sibling; closing brings the list back, read.
  await side.getByRole("button", { name: /^Switch sub-session/ }).click();
  await page.getByRole("menuitem", { name: titles.drill }).waitFor();
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "child-chats-switch.png"),
    });
  await page.getByRole("menuitem", { name: titles.drill }).click();
  const drill = page.getByRole("complementary", { name: titles.drill });
  await drill.getByText(asks.drill).first().waitFor({ timeout: 30_000 });
  await drill.getByRole("button", { name: "Close the sub-session" }).click();
  await list.waitFor();
  await until(
    () => row("queue").getAttribute("data-state"),
    (state) => state === "idle",
    10_000,
    "an answer seen beside the chat counts as read",
  );
  assert.equal(await page.title(), tab);

  // The next report that does start a parent turn takes it along: the two
  // are one turn, and the parent hears what it missed.
  await mcpTool(stack, token, "send_message", {
    sessionId: children.alerts,
    prompt: asks.again,
  });
  const taken = await until(
    () =>
      withDatabase(stack, (database) =>
        database
          .prepare(
            "SELECT delivery, state, delivered_input_id AS input FROM session_inbox WHERE session_id = ? ORDER BY created_at DESC LIMIT 2",
          )
          .all(parent.id),
      ),
    (items) => items.every(({ input }) => input),
    60_000,
    "the parent's next turn takes the held report",
  );
  assert.equal(taken[0].input, taken[1].input, "both reports in one turn");
  assert.deepEqual(taken.map(({ delivery }) => delivery).sort(), [
    "next_turn",
    "turn_end",
  ]);
  await chats.settle(parent.id);

  // Phone width, dark: the child takes the screen and gives it back.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Show chat details" }).click();
  await row("queue").click();
  await side.getByText("填 320 MB/秒。").waitFor({ timeout: 30_000 });
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert.ok(overflow <= 1, `the page scrolls sideways by ${overflow}px`);
  if (screenshots)
    await page.screenshot({ path: join(screenshots, "child-chats-phone.png") });
  await side.getByRole("button", { name: "Close the sub-session" }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
  // The header follows the list: it stops waiting with the last child.
  const waiting = page.locator("header .fdy-waiting-children");
  assert.equal(await waiting.count(), 1, "one child still runs");
  await chats.cancel(children.drill);
  await until(
    () => waiting.count(),
    (count) => count === 0,
    20_000,
    "the header still waits on a child that ended",
  );
  writeFileSync(
    join(dirname(dirname(stack.claudeBin)), "replies.json"),
    JSON.stringify([]),
  );
  console.log(
    "✔ child-chats: listed and opened beside the chat, reports compact in place, a direct question answered without waking the parent",
  );
}
