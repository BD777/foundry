import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

/**
 * DEV-420: an item whose dispatched step is held up behind another
 * conversation says a step is being sent (DEV-422: its activity) instead of
 * "In progress"; the step's row names the reason, its wait and the
 * conversation it waits on, and the person cancels the step.
 * Called by the hermetic web suite with its disposable server and signed-in page.
 */
export async function checkItemDispatch(stack, page, assistant) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "the dispatch check needs a project workspace");
  const itemId = "pai_web_e2e_dispatch";
  const operationId = "paop_web_e2e_dispatch";
  const now = new Date().toISOString();
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  // The step's lease is far ahead: the server's own drain leaves it waiting.
  const lease = new Date(Date.now() + 60 * 60_000).toISOString();
  const operation = {
    id: operationId,
    itemId,
    intentRevision: 1,
    stepKey: "revise-guide",
    workspaceId: workspace.id,
    sourceSessionId: "sess_web_e2e_holder",
    targetSessionId: "sess_web_e2e_helper",
    inputId: "input_web_e2e_dispatch",
    prompt: "Revise the guide.",
    status: "waiting",
    reason: "existing_owner_conflict",
    conflictSessionId: "sess_web_e2e_executor",
    waitingSince: since,
    attempts: 6,
    revision: 9,
    createdAt: since,
    updatedAt: now,
  };
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare(
        `INSERT INTO pa_items
          (id, user_id, assistant_id, text, status, owner, home_workspace_id, plan_json, created_at, updated_at)
          VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', 'assistant', ?, ?, ?, ?)`,
      )
      .run(
        itemId,
        assistant.id,
        assistant.id,
        "Revise the Redis to Hive guide",
        workspace.id,
        JSON.stringify({ mode: "execute", progress: "working" }),
        since,
        now,
      );
    database
      .prepare(
        `INSERT INTO pa_operations
          (id, user_id, assistant_id, item_id, intent_revision, step_key, input_id, status, revision,
           lease_until, created_at, updated_at, request_hash, payload_json)
          VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 1, ?, ?, 'waiting', 9, ?, ?, ?, 'web-e2e', ?)`,
      )
      .run(
        operationId,
        assistant.id,
        assistant.id,
        itemId,
        operation.stepKey,
        operation.inputId,
        lease,
        since,
        now,
        JSON.stringify(operation),
      );
  } finally {
    database.close();
  }
  // Wide enough that Details sits beside the conversation, not in a dialog.
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1600, height: 1000 });
  try {
    await checkDispatchRow(stack, page, assistant, itemId, operationId);
  } finally {
    await page.setViewportSize(viewport);
  }
  console.log(
    "✔ item-dispatch: a held-up step shows its reason and wait, and cancels",
  );
}

async function checkDispatchRow(stack, page, assistant, itemId, operationId) {
  await page.goto(`${stack.base}/items/${itemId}`);
  const article = page.getByRole("article", { name: "Details" });
  const listPath = `/api/assistants/${assistant.id}/operations?view=list`;
  try {
    await article
      .locator('header [data-activity="dispatching"]')
      .getByText("Sending a step", { exact: true })
      .waitFor({ timeout: 15_000 });
  } catch (error) {
    // Say what the page and the server showed instead.
    const shown = await page
      .locator("main")
      .innerText()
      .catch(() => "");
    const listed = await stack.ownerRequest("GET", listPath).catch((e) => e);
    console.error(
      `item-dispatch: page showed:\n${shown.slice(0, 1500)}\noperations listed: ${JSON.stringify(listed).slice(0, 1500)}\nviewport ${JSON.stringify(page.viewportSize())} url ${page.url()}`,
    );
    throw error;
  }
  assert.equal(
    await article.getByText("In progress", { exact: true }).count(),
    0,
    "a held-up step is not shown as in progress",
  );
  await article.getByText("Step revise-guide").waitFor();
  await article.getByText("Waited 10 min · attempt 6").waitFor();
  await article.getByText(/Another conversation executing this item/).waitFor();
  await article
    .getByRole("button", { name: "Open the blocking conversation" })
    .waitFor();
  await article.getByRole("button", { name: "Cancel step" }).click();
  let cancelled;
  for (let tries = 0; tries < 50 && !cancelled; tries++) {
    const listed = await stack.ownerRequest("GET", listPath);
    cancelled = listed.find(
      (entry) => entry.id === operationId && entry.status === "cancelled",
    );
    if (!cancelled) await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(cancelled, "Cancel step cancels the held-up operation");
  await article
    .getByText("Step revise-guide")
    .waitFor({ state: "detached", timeout: 10_000 });
  // The person withdrew the step: nothing is sent and nothing went wrong.
  const status = article.locator("header [data-activity]");
  await status.getByText(/^(Paused|Stalled)$/).waitFor({ timeout: 10_000 });
  assert.equal(
    await page.locator('[data-attention="dispatch_cancelled"]').count(),
    0,
    "a step the person cancelled needs no look",
  );
}
