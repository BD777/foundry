#!/usr/bin/env node
// Deterministic Tier-1 Browser E2E Golden Suite.
//
// Runs real headless Chromium (via Playwright) against a hermetic Foundry stack
// (real foundry-server serving built apps/web/dist + real foundry-worker +
// fake-claude-code.cjs). Zero model tokens, zero real credentials, full cleanup.
//
// Scenarios covered:
//   1. auth-boundary: unauthenticated redirect, invalid password rejected, real login persists reload
//   2. navigation-and-layout: Chats / Devices / Workspaces / Model Providers / Items
//      render cleanly with 0 console/page errors and 0 horizontal overflow on
//      both Desktop (1280x800 light) and Mobile (390x844 dark).
//   3. chat-roundtrip: real composer submission -> SSE streamed reply -> second
//      turn resumes native session and displays recalled codeword in DOM.
//
//   item-activity: needs-you pinned first; list, header, Sessions and footer
//      agree while the holder runs (scripts/e2e/item-activity.mjs)
//   item-star: starred items pinned under Needs you, the row's context menu
//      (right click, long press), group by workspace and only starred,
//      remembered per device (scripts/e2e/item-star.mjs)
//   item-switch: going back to an item reads no transcript and shows in
//      under 150 ms; a first visit paints from the row, one windowed read;
//      the Assistant home likewise (one windowed read of a 90-part home,
//      back to it with no transcript read) (scripts/e2e/item-switch.mjs)
//   private-chat: the composer's Private toggle starts a read-only chat with a
//      lock; Done deletes it on the Server and the device, leaving no trace
//      (scripts/e2e/private-chat.mjs)
//   child-chats: a chat's child sessions listed and opened beside it, their
//      reports compact in place, and a question asked there answered without
//      waking the chat (scripts/e2e/child-chats.mjs)
//   4. request-budget (opt-in, --only-request-budget): idle Chats / Pending / Assistant pages stay inside
//      request and byte budgets on a heavy seeded workspace (scripts/e2e/request-budget.mjs)
//
// Usage:
//   node scripts/e2e/web-e2e.mjs --server-binary <path> [--web-dist apps/web/dist] [--playwright <module>] [--keep]
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { HermeticStack, check, until } from "../lib/hermetic-stack.mjs";
import { checkConnectorWriteSet } from "./connector-write-set.mjs";
import { checkItemDocuments } from "./item-documents.mjs";
import { checkItemUnread } from "./item-unread.mjs";
import { checkItemReports } from "./item-reports.mjs";
import { checkItemSidebar } from "./item-sidebar.mjs";
import { checkItemDispatch } from "./item-dispatch.mjs";
import { checkItemActivity } from "./item-activity.mjs";
import { checkItemSpawn } from "./item-spawn.mjs";
import { checkItemSwitch } from "./item-switch.mjs";
import { checkItemStar } from "./item-star.mjs";
import { checkChildChats } from "./child-chats.mjs";
import { checkPrivateChat } from "./private-chat.mjs";
import { checkRequestBudget } from "./request-budget.mjs";

const { values } = parseArgs({
  options: {
    "server-binary": { type: "string" },
    "worker-cli": { type: "string" },
    "web-dist": { type: "string", default: "apps/web/dist" },
    playwright: { type: "string" },
    keep: { type: "boolean" },
    "only-workspace-chat-tracking": { type: "boolean" },
    "only-model-cutover": { type: "boolean" },
    "only-connector-write-set": { type: "boolean" },
    "only-request-budget": { type: "boolean" },
    "only-item-documents": { type: "boolean" },
    "only-item-unread": { type: "boolean" },
    "only-item-reports": { type: "boolean" },
    "only-item-spawn": { type: "boolean" },
    "only-item-switch": { type: "boolean" },
    "only-item-activity": { type: "boolean" },
    "only-item-star": { type: "boolean" },
    "only-private-chat": { type: "boolean" },
    "only-child-chats": { type: "boolean" },
  },
});

async function loadPlaywright() {
  const candidates = [
    values.playwright,
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "playwright-core",
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      const loaded = await import(mod);
      if (loaded.chromium) return loaded;
      if (loaded.default?.chromium) return loaded.default;
    } catch {
      // Try next candidate
    }
  }
  throw new Error(
    "Playwright is not installed. Pass --playwright <path> or install playwright before running web-e2e.mjs.",
  );
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  check(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: horizontal overflow detected (scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth})`,
  );
}

// A picker insertion puts the caret back on the next frame. fill() selects
// the text and then inserts in a second step, so that pending caret restore
// can land between them, collapse the selection and append the new text to
// the old (CI run 50837828697 sent "@workspace @workspace …").
async function composerSettled(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => resolve())),
  );
}

async function checkAssistantSlashSkills(stack, page, assistant) {
  const workspaces = await stack.request("GET", "/api/workspaces");
  const workspace = workspaces.find(({ id }) => id !== assistant.workspaceId);
  check(workspace, "the skill picker fixture needs a project workspace");
  const referenceSkill = "web-e2e-release-check";
  const itemId = "pai_web_e2e_slash";
  const now = new Date().toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO workspace_draft_skills (workspace_id, execution_root_id, payload_json)
       VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, execution_root_id) DO UPDATE SET payload_json = excluded.payload_json`,
      )
      .run(
        workspace.id,
        workspace.id,
        JSON.stringify({
          enabled: true,
          skills: [
            {
              id: "draft_web_e2e_release",
              name: referenceSkill,
              description: "Verify synthetic rollout",
              status: "ready",
            },
          ],
        }),
      );
    database
      .prepare(
        `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        itemId,
        assistant.id,
        assistant.id,
        "Review a sample release",
        workspace.id,
        now,
        now,
      );
  } finally {
    database.close();
  }
  await page.goto(`${stack.base}/items/${itemId}`, {
    waitUntil: "domcontentloaded",
  });
  const itemComposer = page.locator("textarea").first();
  await itemComposer.fill("/rollout");
  const projectLabel = page.getByText(new RegExp(`^@.+/${referenceSkill}$`));
  await projectLabel.waitFor();
  const displayedReference = await projectLabel.textContent();
  await itemComposer.press("Enter");
  await composerSettled(page);
  check(
    (await itemComposer.inputValue()) === `${displayedReference} `,
    "selecting a project skill should insert the displayed reference and a space",
  );
  const inboxPath = `/api/assistants/${assistant.id}/inbox?itemId=${itemId}`;
  const inbox = await stack.ownerRequest("GET", inboxPath);
  check(
    !JSON.stringify(inbox).includes(referenceSkill),
    "selection should leave the inbox untouched",
  );
  await itemComposer.fill("/no-such-skill");
  await page.getByText(/No skills match/).waitFor();
  await itemComposer.press("Escape");
  await page.getByText(/No skills match/).waitFor({ state: "hidden" });
  await itemComposer.fill("");
  await page.goto(`${stack.base}/assistants/${assistant.id}`, {
    waitUntil: "domcontentloaded",
  });
  const assistantComposer = page.getByRole("textbox", {
    name: "Message to your assistant",
  });
  await assistantComposer.fill("/assistant-proj");
  await page.getByText("/assistant-projects", { exact: true }).waitFor();
  await assistantComposer.press("Tab");
  await composerSettled(page);
  const selected = await assistantComposer.inputValue();
  check(
    selected === "/assistant-projects ",
    `Assistant procedure should insert a native slash token, received ${JSON.stringify(selected)}`,
  );
  await assistantComposer.fill("");
  console.log(
    "✔ assistant skills: the item inserts a scoped reference and the Assistant inserts a native slash token",
  );
  await assistantComposer.fill("@");
  const workspaceOption = page.getByRole("option", { name: /^@/ }).first();
  await workspaceOption.waitFor();
  await assistantComposer.press("Enter");
  await composerSettled(page);
  const workspaceToken = await assistantComposer.inputValue();
  check(
    workspaceToken.startsWith("@"),
    "the project picker should insert a mention",
  );

  const directPrompt = "Check the synthetic figures in the workspace.";
  await assistantComposer.fill(workspaceToken + directPrompt);
  await page.getByRole("button", { name: /^Start in .+ and track$/ }).click();
  const confirmation = page.getByRole("dialog", {
    name: /^Start in .+ and track$/,
  });
  await confirmation
    .getByRole("textbox", { name: "Item title" })
    .fill("Review synthetic workspace figures");
  const [startRequest] = await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith("/tracked-chat"),
    ),
    confirmation
      .getByRole("button", { name: "Start and track", exact: true })
      .click(),
  ]);
  const startedPrompt = startRequest.postDataJSON()?.prompt;
  check(
    startedPrompt === directPrompt,
    `the tracked chat should start with the prompt minus the mention; composer token ${JSON.stringify(workspaceToken)}, sent ${JSON.stringify(startedPrompt)}`,
  );
  const openTrackedChat = page.getByRole("link", {
    name: "Open chat",
    exact: true,
  });
  await openTrackedChat.waitFor();
  const url = new URL(await openTrackedChat.getAttribute("href"), stack.base);
  const sessionId = url.pathname.split("/").at(-1);
  const tracking = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions/${sessionId}/item-tracking`,
  );
  check(
    tracking.text === "Review synthetic workspace figures",
    "the new chat should already be tracked",
  );
  const tracked = await stack.sessionClient(workspace.id).settle(sessionId);
  check(tracked.status === "completed", "the tracked chat fixture must finish");
  const trackedSource = page.getByRole("dialog", {
    name: "Source conversation",
    exact: true,
  });
  const threadPath = `/api/agent-session-threads/${encodeURIComponent(
    tracked.threadId || sessionId,
  )}`;
  try {
    // The chat receipt and terminal status precede the dialog's transcript
    // load. Observe its own thread window before checking the rendered turn.
    const [thread] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === threadPath &&
          requestUrl.searchParams.get("workspaceId") === tracked.workspaceId &&
          response.request().method() === "GET"
        );
      }),
      openTrackedChat.click(),
    ]);
    check(thread.ok(), `tracked chat transcript returned ${thread.status()}`);
    await thread.finished();
    await trackedSource.getByText(directPrompt, { exact: true }).waitFor();
  } catch (cause) {
    throw new Error(
      `Could not read tracked chat ${sessionId} at ${page.url()}. Dialog: ${JSON.stringify(
        await trackedSource.allTextContents(),
      )}`,
      { cause },
    );
  }
  check(
    new URL(page.url()).pathname === `/assistants/${assistant.id}`,
    "directly opening the chat should keep the Assistant URL",
  );
  await page.keyboard.press("Escape");
  await trackedSource.waitFor({ state: "hidden" });

  await assistantComposer.fill("@");
  await workspaceOption.waitFor();
  await assistantComposer.press("Enter");
  await composerSettled(page);
  const task =
    (await assistantComposer.inputValue()) +
    "Compare the synthetic source totals.";
  await assistantComposer.fill(task);
  await assistantComposer.press("Enter");
  const endpoint = `/api/assistants/${assistant.id}/inbox`;
  await page.waitForFunction(
    async ({ endpoint, task, id }) => {
      const entries = await fetch(endpoint).then((response) => response.json());
      return entries.some(
        (entry) => entry.text === task && entry.workspaceRef === id,
      );
    },
    { endpoint, task, id: url.searchParams.get("workspace") },
  );
  console.log(
    "✔ Assistant workspace picker: captures a workspace reference and opens a directly tracked chat in place",
  );
}

async function checkInlineItemWait(stack, page, assistant) {
  const workspaces = await stack.request("GET", "/api/workspaces");
  const workspace = workspaces.find(({ id }) => id !== assistant.workspaceId);
  check(
    workspace,
    "the fixture needs the original project workspace beside the assistant workspace",
  );
  if (values["only-workspace-chat-tracking"]) {
    await checkWorkspaceChatTracking(stack, page, workspace);
    return;
  }
  const session = await stack
    .sessionClient(workspace.id)
    .start("Prepare the comparison.");
  const itemId = "pai_web_e2e_wait";
  const now = new Date().toISOString();
  const question = "请确认要先核对哪一批记录？";
  // There is no person-facing item creation route. Seed only the plan in the
  // disposable stack. The real server creates and resolves the pending entry.
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
      (id, user_id, assistant_id, text, status, source_session_id, created_at, updated_at, plan_json)
      VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(
        itemId,
        assistant.id,
        assistant.id,
        "Compare the records",
        session.id,
        now,
        now,
        JSON.stringify({
          mode: "record",
          progress: "waiting",
          waitingOn: "person",
          waitingFor: question,
        }),
      );
  } finally {
    database.close();
  }

  // The server keeps item waits from its own item changes, never when
  // Needs you is read (DEV-399); this seed went straight to the database.
  // The person's edit through the API is a real change, after which the
  // server opens the item's wait.
  await stack.ownerRequest("PUT", `/api/personal-agent/items/${itemId}`, {
    text: "Compare the records.",
  });
  const before = await until(
    () => stack.ownerRequest("GET", "/api/pending-items"),
    (answer) =>
      answer.items.some(
        (entry) => entry.itemId === itemId && entry.source === "item_wait",
      ),
    15_000,
    "the item's wait should open after its change",
  );
  const pending = before.items.find(
    (entry) => entry.itemId === itemId && entry.source === "item_wait",
  );
  check(
    pending?.state === "open" && pending.itemWaitText === question,
    "server should expose the exact open item wait",
  );
  await page.goto(`${stack.base}/items/${itemId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("dialog", { name: "Details" });
  const request = details.getByRole("region", { name: "Needs you" });
  const wait = request.getByRole("button", { name: /^Review / });
  await wait.press("Enter", { timeout: 15_000 });
  const decision = page.getByRole("dialog", { name: "Needs you", exact: true });
  const fullQuestion = decision
    .locator("article")
    .getByText(question, { exact: true });
  await fullQuestion.waitFor();
  await decision.getByRole("button", { name: "Reply…", exact: true }).click();
  await decision.getByRole("textbox").fill("Please use the second batch.");
  const answerPath = `/api/pending-items/${encodeURIComponent(pending.id)}/answer`;
  const [reply] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === answerPath,
    ),
    decision.getByRole("button", { name: "Send", exact: true }).click(),
  ]);
  check(reply.ok(), `the pending answer returned ${reply.status()}`);
  await fullQuestion.waitFor({ state: "hidden", timeout: 15_000 });
  check(
    new URL(page.url()).pathname === `/items/${itemId}`,
    "answering should preserve item selection",
  );
  const after = await stack.ownerRequest("GET", "/api/pending-items");
  // Other background turns can change the account-wide pending count.
  const matching = after.items.filter((entry) => entry.id === pending.id);
  check(
    matching.length === 1 &&
      matching[0].state === "done" &&
      matching[0].answer === "Please use the second batch.",
    "the shared projection should settle this exact item wait once",
  );
  console.log(
    "✔ inline-item-wait: the sidebar reply settled the real pending row without navigation",
  );
  const sourcePrompt =
    "Review the helper's synthetic results. [FOUNDRY_E2E_TERMINAL_FAILURE]";
  const sourceClient = stack.sessionClient(assistant.workspaceId);
  const source = await sourceClient.start(sourcePrompt);
  await checkItemSource(stack, page, {
    assistantId: assistant.id,
    session: source,
    sourcePrompt,
  });
  await checkWorkspaceChatTracking(stack, page, workspace);
}

async function checkWorkspaceChatTracking(stack, page, workspace) {
  const workspaceId = workspace.id;
  const prompt = "Verify the counts for the linked workspace chat.";
  const title = "Counts from the workspace chat";
  const session = await stack.ownerRequest("POST", "/api/agent-sessions", {
    workspaceId,
    provider: "claude",
    profileId: stack.profile,
    prompt,
    source: "chat",
    title,
  });
  await stack.sessionClient(workspaceId).settle(session.id);
  await page.goto(
    `${stack.base}/chats/${session.id}?workspace=${workspaceId}`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await page
    .getByRole("button", { name: "Ask Assistant to follow", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Ask Assistant to follow" });
  const itemTitle = dialog.getByRole("textbox", { name: "Item title" });
  check(
    (await itemTitle.inputValue()).length > 0,
    "tracking should prefill the chat title",
  );
  await itemTitle.fill("   ");
  await dialog.getByText("Enter an item title to continue.").waitFor();
  check(
    await dialog
      .getByRole("button", { name: "Confirm", exact: true })
      .isDisabled(),
    "a blank title should disable confirmation",
  );
  await itemTitle.fill(title);
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  const link = page
    .getByRole("dialog", { name: "Tracked as item" })
    .getByRole("link", { name: "Open item" });
  await link.waitFor();
  const tracking = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions/${session.id}/item-tracking`,
  );
  check(
    tracking.itemId && tracking.text === title,
    "the chat should link to the titled item",
  );
  await link.click();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("dialog", { name: "Details" });
  await details
    .getByRole("link", { name: workspace.name, exact: true })
    .waitFor();
  check(
    !(await details.getByText("A workspace you can't see").count()),
    "item details should name the visible workspace",
  );
  await details.getByRole("link", { name: new RegExp(title) }).click();
  const source = page.getByRole("dialog", { name: "Source conversation" });
  await source.getByText(prompt, { exact: true }).waitFor();
  check(
    new URL(page.url()).pathname === `/items/${tracking.itemId}`,
    "opening the linked chat should preserve the item URL",
  );
  await page.goto(
    `${stack.base}/chats/${session.id}?workspace=${workspaceId}`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await page
    .getByRole("button", { name: "Tracked as item", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Stop following", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Ask Assistant to follow", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Follow in: New item", exact: true })
    .click();
  await page
    .getByRole("menuitemradio", { name: "Existing item", exact: true })
    .click();
  const search = dialog.getByRole("combobox", { name: "Search open items" });
  await search.fill("DEV-365 no matching item 8921");
  await dialog.getByText("No open items match.").waitFor();
  await search.fill(title);
  const result = dialog.getByRole("option", { name: title, exact: true });
  await result.waitFor();
  const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
  check(
    await confirm.isDisabled(),
    "filtering alone should not choose an item",
  );
  await search.press("ArrowDown");
  await search.press("Enter");
  await confirm.click();
  await link.waitFor();
  check(
    (await link.getAttribute("href")) === `/items/${tracking.itemId}`,
    "choosing an existing item should reuse its ID",
  );
  console.log(
    "✔ workspace-chat-tracking: created an item, opened its source chat, and linked that chat back to the existing item",
  );
}

async function checkUnreadWorkspaceChats(stack, page, assistant) {
  const workspaces = await stack.request("GET", "/api/workspaces");
  const workspace = workspaces.find(({ id }) => id !== assistant.workspaceId);
  const title =
    "Unread project answer fixture — check the counts for the prior synthetic workspace export before archiving";
  await page.setViewportSize({ width: 390, height: 844 });
  const session = await stack.ownerRequest("POST", "/api/agent-sessions", {
    workspaceId: workspace.id,
    provider: "claude",
    profileId: stack.profile,
    prompt: "Return the synthetic review answer.",
    source: "chat",
    title,
  });
  const completed = await stack.sessionClient(workspace.id).settle(session.id);
  check(
    completed.answerRevision,
    `unread fixture needs a completed answer (${completed.status})`,
  );
  // Automatic naming can give multiple chats the fake model's "OK".
  // Give this fixture an explicit title through the normal rename route.
  await stack.ownerRequest("POST", `/api/chats/${session.id}/title`, {
    workspaceId: workspace.id,
    title,
  });
  const before = await stack.ownerRequest("GET", "/api/pending-items");
  check(
    !before.bySession[session.id],
    "the unread fixture should not start with a Needs you request",
  );
  const visitUnread = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === "/api/unread-workspace-chats" &&
          reply.ok(),
      ),
      page.goto(`${stack.base}/pending`, { waitUntil: "domcontentloaded" }),
    ]);
    const list = await response.json();
    // The count also includes items' unread replies (DEV-419) that earlier
    // cases leave behind, so only its form is checked here.
    await page.getByText(/^Unread chats \d+$/).click();
    return {
      region: page.getByRole("region", { name: "Unread chats", exact: true }),
      list,
    };
  };
  const unread = await visitUnread();
  const fixture = unread.list.sessions.find(({ id }) => id === session.id);
  check(
    fixture,
    `unread list is missing the completed fixture (returned: ${unread.list.sessions.map(({ title }) => title).join(", ")})`,
  );
  check(
    fixture.title === title,
    "the unread list should use the explicit title",
  );
  check(
    fixture.answerAt && fixture.answerExcerpt,
    "the unread row should show when the answer arrived and a preview",
  );
  const row = unread.region.getByRole("listitem").filter({ hasText: title });
  await row.getByText(workspace.name, { exact: true }).waitFor();
  await row.getByText("·", { exact: true }).waitFor();
  await row.locator("time").waitFor();
  await row
    .getByRole("button", { name: "Ask Assistant to follow", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Ask Assistant to follow" });
  await dialog.getByRole("textbox", { name: "Item title" }).waitFor();
  const [tracked] = await Promise.all([
    page.waitForResponse(
      (reply) =>
        reply.request().method() === "PUT" &&
        new URL(reply.url()).pathname ===
          `/api/agent-sessions/${session.id}/item-tracking`,
    ),
    dialog.getByRole("button", { name: "Confirm", exact: true }).click(),
  ]);
  check(tracked.ok(), `unread follow-up responded with ${tracked.status()}`);
  const item = await tracked.json();
  check(item.itemId, "an unread chat should link to the new item");
  const linked = page.getByRole("dialog").filter({
    has: page.getByRole("link", { name: "Open item", exact: true }),
  });
  await linked.waitFor();
  await page.keyboard.press("Escape");
  await linked.waitFor({ state: "hidden" });
  await assertNoHorizontalOverflow(page, "mobile unread row");
  await unread.region.getByText(title, { exact: true }).click();
  await page.waitForURL((url) => url.pathname === `/chats/${session.id}`);
  await page.waitForFunction(
    async ({ workspaceId, sessionId }) => {
      const response = await fetch(
        `/api/workspace-chat-read-state?workspaceId=${workspaceId}`,
      );
      const states = await response.json();
      return Boolean(states[sessionId]?.revision);
    },
    { workspaceId: workspace.id, sessionId: session.id },
  );
  const afterView = await visitUnread();
  check(
    !afterView.list.sessions.some(({ id }) => id === session.id),
    "the opened chat should no longer be listed as unread",
  );
  await afterView.region
    .getByText(title, { exact: true })
    .waitFor({ state: "hidden" });
  const after = await stack.ownerRequest("GET", "/api/pending-items");
  // Other fixture sessions may resolve requests while this view is open.
  check(
    !after.bySession[session.id],
    "reading this chat must not add a request",
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  console.log(
    "✔ unread-workspace-chats: opening a real answer shares read state without adding a Needs you request",
  );
}

async function checkItemSource(
  stack,
  page,
  { assistantId, session, sourcePrompt },
) {
  const itemId = "pai_web_e2e_source";
  const now = new Date().toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
      (id, user_id, assistant_id, text, status, source_session_id, created_at, updated_at)
      VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        itemId,
        assistantId,
        assistantId,
        "Review the helper's results",
        session.id,
        now,
        now,
      );
    database
      .prepare(
        `INSERT INTO pa_item_helpers
      (session_id, assistant_id, item_id, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(session.id, assistantId, itemId, now);
  } finally {
    database.close();
  }
  const failure = await until(
    async () => {
      const pending = await stack.ownerRequest("GET", "/api/pending-items");
      return (
        pending.items.find(
          (entry) =>
            entry.sessionId === session.id && entry.source === "turn_failed",
        ) ?? null
      );
    },
    (entry) => entry?.state === "open" && entry.itemId === itemId,
    15_000,
    "the source session's terminal failure did not appear as an open item request",
  );
  await page.goto(`${stack.base}/items/${itemId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("dialog", { name: "Details", exact: true });
  const review = details
    .getByRole("region", { name: "Needs you" })
    .getByRole("button", { name: /^Review / });
  try {
    await review.click();
  } catch (cause) {
    const requests = (
      await stack.ownerRequest("GET", "/api/pending-items")
    ).items
      .filter((entry) => entry.itemId === itemId)
      .map(({ id, source, state, resolutionDetail }) => ({
        id,
        source,
        state,
        resolutionDetail,
      }));
    const sidebar = await details.allTextContents();
    throw new Error(
      `could not open failure ${failure.id}; requests: ${JSON.stringify(requests)}; sidebar: ${JSON.stringify(sidebar)}`,
      { cause },
    );
  }
  const requestDialog = page.getByRole("dialog", {
    name: "Needs you",
    exact: true,
  });
  const pendingLink = await requestDialog
    .getByRole("link", { name: "View in Needs you", exact: true })
    .getAttribute("href");
  check(
    new URL(pendingLink, stack.base).searchParams.get("item") === failure.id,
    "Review should open the server-recorded request for this source session",
  );
  const open = requestDialog.getByRole("button", {
    name: "Fix in chat",
    exact: true,
  });
  const itemURL = page.url();
  await open.click();
  const overlay = page.getByRole("dialog", {
    name: "Source conversation",
    exact: true,
  });
  await overlay
    .getByText(sourcePrompt, { exact: true })
    .waitFor({ timeout: 15_000 });
  const sourceComposer = overlay.getByRole("textbox");
  await sourceComposer.waitFor({ timeout: 15_000 });
  check(
    await sourceComposer.evaluate((input) => {
      const dialog = input.closest('[role="dialog"]');
      if (!dialog) return false;
      const gap =
        dialog.getBoundingClientRect().bottom -
        input.getBoundingClientRect().bottom;
      return gap >= 0 && gap < 150;
    }),
    "the transcript and composer should fill the source dialog",
  );
  check(
    page.url() === itemURL,
    "opening the helper source must retain the item",
  );
  await overlay
    .getByRole("button", { name: "Close Source conversation" })
    .click();
  await overlay.waitFor({ state: "hidden" });
  await open.waitFor();
  await page.waitForFunction(
    () => document.activeElement?.textContent.trim() === "Fix in chat",
  );
  await open.click();
  const composer = overlay.getByRole("textbox");
  const followUp = "Check the next synthetic batch.";
  await composer.fill(followUp);
  const [sent] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        [
          `/api/agent-sessions/${session.id}/messages`,
          `/api/chats/${session.threadId || session.id}/queue`,
        ].includes(new URL(response.url()).pathname),
      { timeout: 15_000 },
    ),
    composer.press("Enter"),
  ]);
  check(sent.ok(), "the source composer must send to the source session");
  check(page.url() === itemURL, "source reply must retain the item");
  console.log(
    "✔ item-source-conversation: focus returned to Details and the overlay composer replied to the exact session",
  );
}

async function checkModelCutover(stack, page, assistant) {
  for (const path of ["/model-providers/default", "/model-providers/groups"]) {
    await page.goto(stack.base + path);
    await page.waitForURL(
      (url) => url.pathname === "/model-providers/subscriptions",
    );
  }
  await page.goto(`${stack.base}/assistants/${assistant.id}/settings/models`);
  const preference = page.getByRole("textbox", {
    name: "Your model preference",
  });
  const prose =
    "Prefer a responsive model for routine reviews. For a risky migration, choose an account that can inspect the full repository and verify rollback.";
  await preference.fill(prose);
  check(
    await preference.evaluate((field) => {
      const style = getComputedStyle(field);
      return style.boxShadow !== "none" && style.overflowY === "auto";
    }),
    "the long preference should have a field boundary and bounded overflow",
  );
  await page
    .getByRole("button", { name: "Save preference", exact: true })
    .click();
  await page.waitForFunction(async (expected) => {
    const response = await fetch("/api/model-preference");
    return response.ok && (await response.json()).preference === expected;
  }, prose);
  await page.reload();
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[aria-label="Your model preference"]')?.value ===
      expected,
    prose,
  );

  await stack.ownerRequest("POST", "/api/profiles", {
    id: "s5b-endpoint",
    label: "Cutover test endpoint",
    runtime: "codex",
    authMode: "custom",
    connectionType: "openai_compatible",
    baseUrl: "https://synthetic.invalid/v1",
    model: "fixture-model",
  });
  await page.goto(`${stack.base}/model-providers/endpoints`);
  await page.getByRole("button", { name: "Limits and pricing" }).click();
  await page
    .getByRole("spinbutton", { name: "Requests per minute (QPM)" })
    .fill("120");
  const [providerSave] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname ===
          "/api/model-providers/s5b-endpoint/facts",
    ),
    page.getByRole("button", { name: "Save", exact: true }).click(),
  ]);
  check(
    providerSave.ok(),
    `provider limit save returned ${providerSave.status()}`,
  );
  const facts = await stack.ownerRequest(
    "GET",
    "/api/model-providers/s5b-endpoint/facts",
  );
  check(facts.settings.limits.qpm === 120, "provider QPM should persist");

  const guidePath = "/api/model-guides/cutover-review";
  const guide = {
    id: "cutover-review",
    displayName: "Cutover review guide",
    expectedRevision: 0,
    changeSummary: "Seeded guide",
    sections: { summary: "Review scoped changes." },
  };
  await stack.ownerRequest("PUT", guidePath, guide);
  await page.goto(`${stack.base}/model-providers/guides`);
  await page
    .getByRole("button", { name: "Open guide Cutover review guide" })
    .click();
  await page.getByRole("button", { name: "Edit guide" }).click();
  const editor = page.getByRole("dialog");
  await editor
    .locator("textarea")
    .first()
    .fill("My review notes about a multi-step migration.");
  await editor.locator("input[required]").fill("Add a rollback check");
  await stack.ownerRequest("PUT", guidePath, {
    ...guide,
    expectedRevision: 1,
    sections: { summary: "An intervening update." },
  });
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await editor.getByText(/now at revision 2/i).waitFor();
  check(
    (await editor.locator("textarea").first().inputValue()).startsWith(
      "My review notes",
    ),
    "conflict should preserve the draft",
  );

  const workspaces = await stack.request("GET", "/api/workspaces");
  const project = workspaces.find(({ id }) => id !== assistant.workspaceId);
  check(project, "model cutover fixture needs a project workspace");
  const client = stack.sessionClient(project.id);
  const session = await client.start(
    "Inspect the rollback path in this example.",
  );
  await client.settle(session.id);
  const item = "pai_web_e2e_model_cutover";
  const now = new Date().toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
      (id, user_id, assistant_id, text, status, source_session_id, created_at, updated_at)
      VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        item,
        assistant.id,
        assistant.id,
        "Verify a multi-stage migration against the rollback and recovery plan",
        session.id,
        now,
        now,
      );
    database
      .prepare(
        `INSERT INTO pa_item_helpers
      (session_id, assistant_id, item_id, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(session.id, assistant.id, item, now);
    const add = database.prepare(`INSERT INTO session_model_inputs
      (session_id,input_id,owner_user_id,runtime,profile_id,model,effort,task_type,reason,accepted_at)
      VALUES (?,?,(SELECT owner_user_id FROM assistants WHERE id = ?),'claude',?,?,'high','review',?,?)`);
    for (let n = 1; n <= 12; n++) {
      add.run(
        session.id,
        `fixture-${n}`,
        assistant.id,
        `account-${n % 2}`,
        `review-model-${n}`,
        `Switch ${n} after reviewing the previous attempt and verifying the account has capacity for the remaining work.`,
        new Date(Date.now() + n * 1000).toISOString(),
      );
    }
  } finally {
    database.close();
  }
  const detail = await stack.ownerRequest(
    "GET",
    `/api/assistants/${assistant.id}/items/${item}`,
  );
  const history = detail.modelHistory?.find(
    ({ sessionId }) => sessionId === session.id,
  );
  check(
    history?.switches[0]?.to.model === "review-model-12" &&
      history.nextOffset === 10,
    "the seeded item should expose its first page of model switches",
  );
  await page.setViewportSize({ width: 1600, height: 844 });
  await page.goto(`${stack.base}/items/${item}`);
  const details = page.getByRole("button", { name: "Details", exact: true });
  const openPlan = page.getByRole("button", {
    name: "Execution plan",
    exact: true,
  });
  await openPlan.or(details).first().waitFor();
  if (!(await openPlan.isVisible())) await details.click();
  await openPlan.waitFor();
  check(
    (await page.getByRole("heading", { name: "Now", exact: true }).count()) ===
      0,
    "model history alone should not create an empty Now section",
  );
  await openPlan.click();
  const plan = page.getByRole("region", {
    name: "Execution plan",
    exact: true,
  });
  const latestSwitch = plan
    .locator("li")
    .filter({ has: page.getByText("review-model-12", { exact: true }) })
    .first();
  const reasonToggle = latestSwitch.getByRole("button", {
    name: "Show reason",
  });
  await reasonToggle.click();
  const collapse = latestSwitch.getByRole("button", { name: "Hide reason" });
  check(
    (await collapse.getAttribute("aria-expanded")) === "true",
    "the switch reason can be expanded",
  );
  await collapse.click();
  const [historyPage] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).searchParams.get("modelHistoryOffset") === "10",
    ),
    plan.getByRole("button", { name: "Show earlier switches" }).click(),
  ]);
  check(
    historyPage.ok(),
    "the server should return the next switch-history page",
  );
  await plan.getByText(/Switch 2 after/).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await assertNoHorizontalOverflow(
        page,
        `model history ${width} ${colorScheme}`,
      );
    }
  }
  console.log(
    "✔ model-cutover: redirects, preference, provider limits, guide conflict and paged switch history",
  );
}

async function runSuite(stack, playwright) {
  const browser = await playwright.chromium.launch({ headless: true });
  const pageErrors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: "light",
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Auth boundary & real login
    await page.goto(stack.base, { waitUntil: "domcontentloaded" });
    await page
      .getByLabel(/username/i)
      .or(
        page.locator('input[name="username"], input[autocomplete="username"]'),
      )
      .first()
      .waitFor({ timeout: 15_000 });
    const usernameInput = page
      .locator(
        'input[name="username"], input[autocomplete="username"], input[type="text"]',
      )
      .first();
    const passwordInput = page.locator('input[type="password"]').first();
    const submitButton = page.locator('button[type="submit"]').first();

    await usernameInput.fill(stack.ownerUsername);
    await passwordInput.fill("wrong-password-123");
    await submitButton.click();
    await page.waitForTimeout(400);
    // Must stay unauthenticated on wrong password
    check(
      await passwordInput.isVisible(),
      "wrong password should keep user on login gate",
    );

    await passwordInput.fill(stack.password);
    await submitButton.click();
    await page.waitForFunction(
      () => !document.querySelector('input[type="password"]'),
      null,
      { timeout: 15_000 },
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("nav, aside, main", { timeout: 15_000 });
    check(
      (await page.locator('input[type="password"]').count()) === 0,
      "session cookie must persist across reload",
    );
    console.log(
      "✔ auth-boundary: bad password rejected, valid login persists reload",
    );

    // 2. Core routes render cleanly (Desktop light + Mobile dark)
    const routes = [
      "/chats",
      "/devices",
      "/workspaces",
      "/model-providers",
      "/items",
    ];
    for (const route of routes) {
      await page.goto(`${stack.base}${route}`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForSelector("main, [role='main'], body", {
        timeout: 15_000,
      });
      await page.waitForTimeout(350);
      await assertNoHorizontalOverflow(page, `desktop-light ${route}`);
    }

    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
      storageState: await context.storageState(),
    });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on("pageerror", (err) =>
      pageErrors.push(`mobile: ${err.message}`),
    );
    for (const route of routes) {
      await mobilePage.goto(`${stack.base}${route}`, {
        waitUntil: "domcontentloaded",
      });
      await mobilePage.waitForSelector("main, [role='main'], body", {
        timeout: 15_000,
      });
      await mobilePage.waitForTimeout(350);
      await assertNoHorizontalOverflow(mobilePage, `mobile-dark ${route}`);
    }
    await mobileContext.close();
    console.log(
      `✔ navigation-and-layout: ${routes.length} routes verified on 1280x800 light & 390x844 dark with 0 overflow`,
    );

    const assistant = await stack.ownerRequest("POST", "/api/personal-agent", {
      deviceId: stack.deviceId,
      timezone: "Etc/UTC",
    });
    if (values["only-model-cutover"]) {
      await checkModelCutover(stack, page, assistant);
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      return;
    }
    if (values["only-request-budget"]) {
      // Opt-in: idles three pages for minutes, and is a guard for the
      // live-data work (docs/live-data-design.md), not part of the default run.
      await checkRequestBudget(stack, browser, assistant);
      await context.close();
      return;
    }
    if (values["only-item-switch"]) {
      await checkItemSwitch(stack, page, assistant);
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-child-chats"]) {
      const workspaces = await stack.request("GET", "/api/workspaces");
      const project = workspaces.find(({ id }) => id !== assistant.workspaceId);
      check(project, "child chats need a project workspace");
      await checkChildChats(
        stack,
        page,
        project,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-private-chat"]) {
      const workspaces = await stack.request("GET", "/api/workspaces");
      const project = workspaces.find(({ id }) => id !== assistant.workspaceId);
      check(project, "private chat needs a project workspace");
      await checkPrivateChat(
        stack,
        page,
        project,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-star"]) {
      await checkItemStar(
        stack,
        page,
        browser,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-activity"]) {
      await checkItemDispatch(stack, page, assistant);
      await checkItemActivity(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-spawn"]) {
      await checkItemSpawn(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-reports"]) {
      await checkItemReports(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-unread"]) {
      await checkItemUnread(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-item-documents"]) {
      await checkItemDocuments(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    if (values["only-connector-write-set"]) {
      await checkConnectorWriteSet(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }
    await checkAssistantSlashSkills(stack, page, assistant);
    if (values["only-workspace-chat-tracking"]) {
      await checkInlineItemWait(stack, page, assistant);
      await checkItemSidebar(
        stack,
        page,
        assistant,
        process.env.WEB_E2E_SCREENSHOTS,
      );
      await checkUnreadWorkspaceChats(stack, page, assistant);
      check(
        pageErrors.length === 0,
        `uncaught browser page errors: ${pageErrors.join("; ")}`,
      );
      await context.close();
      return;
    }

    // 3. Use the project workspace explicitly. The Assistant picker above
    // may leave its private workspace selected in the browser.
    const workspaces = await stack.request("GET", "/api/workspaces");
    const project = workspaces.find(({ id }) => id !== assistant.workspaceId);
    check(project, "chat roundtrip needs a project workspace");
    await page.goto(`${stack.base}/chats?workspace=${project.id}`, {
      waitUntil: "domcontentloaded",
    });
    // The picker may have created a project chat that the list auto-selects.
    // Start a fresh chat before expecting the create-session request.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const composer = page.locator("textarea:visible:not([readonly])").first();
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    await composer.fill("Remember codeword QUARTZ-88.");
    const send = page.getByRole("button", {
      name: "Send chat message",
      exact: true,
    });
    await send.click({ trial: true });
    const [started] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/agent-sessions",
      ),
      send.click(),
    ]);
    check(
      started.ok(),
      `chat roundtrip start responded with ${started.status()}`,
    );
    const chat = await started.json();
    check(
      chat.workspaceId === project.id,
      "chat roundtrip should start in its project workspace",
    );

    await page.waitForFunction(
      () => document.body.innerText.includes("OK"),
      null,
      { timeout: 45_000 },
    );

    await composer.fill("Which codeword did I give you?");
    await composer.press("Enter");
    await page.waitForFunction(
      () => document.body.innerText.includes("QUARTZ-88"),
      null,
      { timeout: 45_000 },
    );
    console.log(
      "✔ chat-roundtrip: two-turn browser chat resumed native session and rendered QUARTZ-88",
    );
    await checkPrivateChat(
      stack,
      page,
      project,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkChildChats(
      stack,
      page,
      project,
      process.env.WEB_E2E_SCREENSHOTS,
    );

    await checkInlineItemWait(stack, page, assistant);
    await checkItemSidebar(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemDocuments(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemUnread(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemReports(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemDispatch(stack, page, assistant);
    await checkItemActivity(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemSpawn(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkItemSwitch(stack, page, assistant);
    await checkItemStar(
      stack,
      page,
      browser,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );
    await checkUnreadWorkspaceChats(stack, page, assistant);
    await checkConnectorWriteSet(
      stack,
      page,
      assistant,
      process.env.WEB_E2E_SCREENSHOTS,
    );

    check(
      pageErrors.length === 0,
      `uncaught browser page errors: ${pageErrors.join("; ")}`,
    );
    await context.close();
  } finally {
    await browser.close();
  }
}

async function main() {
  const playwright = await loadPlaywright();
  const stack = new HermeticStack({
    serverBinary: values["server-binary"],
    workerCLI: values["worker-cli"],
    webDistDir: resolve(values["web-dist"]),
    ownerUsername: "e2e-owner",
    prefix: "foundry-web-e2e-",
  });
  let failed = false;
  try {
    await stack.boot();
    await stack.waitWorkerOnline();
    await runSuite(stack, playwright);
  } catch (error) {
    failed = true;
    console.error(`✖ web-e2e: ${error.stack ?? error.message}`);
    stack.printLogTails();
  } finally {
    await stack.teardown(values.keep);
  }
  if (stack.leaked) failed = true;
  process.exitCode = failed ? 1 : 0;
}

await main();
