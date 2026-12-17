import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// 2026-12-17: many items stay open for a long time. The person stars the ones
// to keep in sight (the row's context menu: right click, or a long press on
// touch); the open list pins them under 「Starred」 below 「Needs you」, and a
// view menu beside the search groups the rest by date or by home workspace
// and shows only the starred ones. The star lives on the server (every
// device agrees); the view is this device's.

const ids = {
  starred: "pai_web_e2e_star_starred",
  project: "pai_web_e2e_star_project",
  projectOld: "pai_web_e2e_star_project_old",
  inbox: "pai_web_e2e_star_inbox",
};

const texts = {
  starred: "Renew the team's on-call rotation before the holidays",
  project: "Draft the migration guide for the storage cutover",
  projectOld: "Collect feedback on the onboarding checklist",
  inbox: "Book a room for the quarterly planning offsite",
};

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

async function sectionLabels(page) {
  return page
    .locator("[data-items-list] > section[aria-label]")
    .evaluateAll((sections) =>
      sections.map((section) => section.getAttribute("aria-label")),
    );
}

async function assertNoOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: horizontal overflow (scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth})`,
  );
}

async function chooseView(page, role, name) {
  await page.getByRole("button", { name: "View options" }).click();
  await page.getByRole(role, { name }).click();
}

/** Called by the hermetic web suite with its disposable server and signed-in page. */
export async function checkItemStar(
  stack,
  page,
  browser,
  assistant,
  screenshots,
) {
  const workspace = (await stack.request("GET", "/api/workspaces")).find(
    (entry) => entry.id !== assistant.workspaceId,
  );
  assert.ok(workspace, "the star check needs a project workspace");
  const minutesAgo = (minutes) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const database = new DatabaseSync(stack.database);
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const addItem = database.prepare(
      `INSERT INTO pa_items
       (id, user_id, assistant_id, text, status, home_workspace_id, created_at, updated_at, quote, summary, plan_json, owner)
       VALUES (?, (SELECT owner_user_id FROM assistants WHERE id = ?), ?, ?, 'open', ?, ?, ?, '', '', ?, 'person')`,
    );
    const plan = JSON.stringify({ mode: "record", progress: "inbox" });
    // The starred item last changed weeks ago: without its star it sits
    // far down the list.
    const seeds = [
      ["starred", workspace.id, minutesAgo(60 * 24 * 21)],
      ["project", workspace.id, minutesAgo(2)],
      ["inbox", "", minutesAgo(4)],
      ["projectOld", workspace.id, minutesAgo(60 * 26)],
    ];
    for (const [key, home, at] of seeds)
      addItem.run(
        ids[key],
        assistant.id,
        assistant.id,
        texts[key],
        home,
        at,
        at,
        plan,
      );
  } finally {
    database.close();
  }

  // The person's star over REST: the mark alone, the order kept.
  const before = await stack.ownerRequest(
    "GET",
    `/api/personal-agent/items/${ids.starred}`,
  );
  const starred = await stack.ownerRequest(
    "PUT",
    `/api/personal-agent/items/${ids.starred}`,
    { starred: true },
  );
  assert.equal(starred.starred, true);
  assert.ok(starred.starredAt, "the star records when");
  assert.equal(starred.updatedAt, before.item.updatedAt, "a star is no update");
  assert.equal(starred.revision, before.item.revision, "a star is no edit");

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 800 });
  try {
    await page.goto(`${stack.base}/items`);
    await page.evaluate(() => localStorage.removeItem("foundry.items.view"));
    await page.reload();
    const pinned = page.locator('section[data-pinned="starred"]');
    await waitOrExplain(
      page,
      pinned.locator(`button[title="${texts.starred}"]`),
      "the starred item is pinned",
    );
    await pinned
      .locator(`button[title="${texts.starred}"]`)
      .getByRole("img", { name: "Starred" })
      .waitFor();
    const dateLabels = await sectionLabels(page);
    const starredAt = dateLabels.indexOf("Starred");
    assert.ok(starredAt >= 0, `sections: ${dateLabels}`);
    assert.ok(
      dateLabels.slice(0, starredAt).every((label) => label === "Needs you"),
      `only Needs you above Starred: ${dateLabels}`,
    );
    assert.equal(dateLabels[starredAt + 1], "Today", `sections: ${dateLabels}`);
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.screenshot({
        path: join(screenshots, "item-star-desktop-date.png"),
      });
    }

    // The row's context menu stars the project item.
    const projectRow = page.locator(`button[title="${texts.project}"]`);
    await projectRow.click({ button: "right" });
    const starEntry = page.getByRole("menuitem", { name: "Star" });
    await waitOrExplain(page, starEntry, "the row's context menu offers Star");
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, "item-star-desktop-context-menu.png"),
      });
    await starEntry.click();
    await waitOrExplain(
      page,
      pinned.locator(`button[title="${texts.project}"]`),
      "the starred project item moves into Starred",
    );
    const onlyStarred = await stack.ownerRequest(
      "GET",
      "/api/personal-agent/items?view=open&starred=true&limit=200",
    );
    assert.deepEqual(
      onlyStarred.items.map((entry) => entry.id).sort(),
      [ids.project, ids.starred].sort(),
    );

    // Group the rest by workspace: the pinned groups stay on top.
    await chooseView(page, "menuitemradio", "Workspace");
    await waitOrExplain(
      page,
      page.locator(`section[aria-label="Assistant's inbox"]`),
      "the inbox section shows",
    );
    const workspaceLabels = await sectionLabels(page);
    const firstRest = workspaceLabels.indexOf("Starred") + 1;
    assert.ok(
      workspaceLabels.slice(firstRest).includes(workspace.name),
      `a section names the workspace: ${workspaceLabels}`,
    );
    assert.equal(
      await page
        .locator(`section[aria-label="${workspace.name}"]`)
        .locator(`button[title="${texts.projectOld}"]`)
        .count(),
      1,
    );
    assert.match(new URL(page.url()).search, /group=workspace/);
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, "item-star-desktop-workspace.png"),
      });
    // This device remembers the view.
    await page.goto(`${stack.base}/items`);
    await waitOrExplain(
      page,
      page.locator(`section[aria-label="Assistant's inbox"]`),
      "the remembered view groups by workspace",
    );

    // Only starred.
    await chooseView(page, "menuitemcheckbox", "Only starred");
    await page
      .locator(`button[title="${texts.inbox}"]`)
      .waitFor({ state: "detached" });
    assert.equal(
      await page.locator('section[data-pinned="starred"]').count(),
      0,
      "only starred needs no Starred group of its own",
    );
    await chooseView(page, "menuitemcheckbox", "Only starred");
    await page.locator(`button[title="${texts.inbox}"]`).waitFor();

    // A phone, by touch: the same view, and a long press opens the menu.
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
      storageState: await page.context().storageState(),
    });
    try {
      const mobile = await phone.newPage();
      await mobile.goto(`${stack.base}/items`);
      await waitOrExplain(
        mobile,
        mobile.locator(`section[aria-label="Assistant's inbox"]`),
        "the phone shows the workspace view",
      );
      await assertNoOverflow(mobile, "items by workspace at 390");
      if (screenshots)
        await mobile.screenshot({
          path: join(screenshots, "item-star-mobile-workspace.png"),
        });
      await chooseView(mobile, "menuitemradio", "Date");
      await mobile.locator('section[aria-label="Today"]').waitFor();
      await assertNoOverflow(mobile, "items by date at 390");
      if (screenshots)
        await mobile.screenshot({
          path: join(screenshots, "item-star-mobile-date.png"),
        });
      const row = mobile.locator(`button[title="${texts.inbox}"]`);
      const box = await row.boundingBox();
      assert.ok(box, "the inbox row is on screen");
      const point = {
        bubbles: true,
        pointerType: "touch",
        isPrimary: true,
        clientX: box.x + box.width / 2,
        clientY: box.y + box.height / 2,
      };
      await row.dispatchEvent("pointerdown", point);
      await mobile.waitForTimeout(900);
      await row.dispatchEvent("pointerup", point);
      await waitOrExplain(
        mobile,
        mobile.getByRole("menuitem", { name: "Star" }),
        "a long press opens the row's menu",
      );
      await assertNoOverflow(mobile, "context menu at 390");
      if (screenshots)
        await mobile.screenshot({
          path: join(screenshots, "item-star-mobile-context-menu.png"),
        });
      await mobile.keyboard.press("Escape");
    } finally {
      await phone.close();
    }
  } finally {
    // Leave the suite as it found it: no stars, the default view.
    for (const id of Object.values(ids))
      await stack
        .ownerRequest("DELETE", `/api/personal-agent/items/${id}`)
        .catch(() => undefined);
    await page
      .evaluate(() => localStorage.removeItem("foundry.items.view"))
      .catch(() => undefined);
    await page.setViewportSize(viewport);
  }
  console.log(
    "✔ item-star: starred items pinned under Needs you; the row menu stars (right click, long press); group by workspace and only starred, remembered per device, no overflow at 390",
  );
}
