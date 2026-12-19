import { existsSync } from "node:fs";
import { join } from "node:path";
import { check, until } from "../lib/hermetic-stack.mjs";
import {
  checkNoTraces,
  privateSessionDirectories,
} from "../lib/private-traces.mjs";

// 2026-12-19 (DEV-423): the person starts a private chat from the composer.
// Its workspace is read-only for it (the worker's sandbox refuses a write),
// it shows a lock, Done replaces Archive, and Done deletes it for good: the
// Server answers 404, the list drops it, the device's private directory is
// gone and no file of the stack (database and WAL included) holds its words.

export async function checkPrivateChat(stack, page, project, screenshots) {
  const devices = await stack.ownerRequest("GET", "/api/devices");
  const device = devices.find((item) => item.id === stack.deviceId);
  check(
    device?.capabilities?.includes("private_sessions"),
    `the Worker does not offer private chats (capabilities: ${device?.capabilities}); it needs bubblewrap or macOS`,
  );
  const codeword = "LOCKET-57";
  await page.goto(`${stack.base}/chats?workspace=${project.id}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const toggle = page.getByRole("button", { name: "Private", exact: true });
  await toggle.waitFor({ timeout: 15_000 });
  check(!(await toggle.isDisabled()), "the Private toggle is disabled");
  await toggle.click();
  check(
    (await toggle.getAttribute("aria-pressed")) === "true",
    "the Private toggle did not turn on",
  );
  await page.getByText("the workspace is read-only for it").first().waitFor();
  await page.getByText("Read-only", { exact: true }).first().waitFor();
  check(
    !(await page.getByText("Full access", { exact: true }).count()),
    "a private chat's composer still offers Full access",
  );
  const composer = page.locator("textarea:visible:not([readonly])").first();
  await composer.fill(
    `Remember codeword ${codeword}. [FOUNDRY_E2E_TRY_WRITE private-ui-write.txt]`,
  );
  const [started] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/agent-sessions",
    ),
    page
      .getByRole("button", { name: "Send chat message", exact: true })
      .click(),
  ]);
  check(started.ok(), `private chat start: ${started.status()}`);
  check(
    JSON.parse(started.request().postData() ?? "{}").private === true,
    "the composer did not ask for a private chat",
  );
  const chat = await started.json();
  check(
    chat.private === true && chat.workspaceAccess === "read",
    `the chat is not private and read-only: ${chat.private} ${chat.workspaceAccess}`,
  );
  await page.waitForFunction(
    () => document.body.innerText.includes("WRITE_DENIED"),
    null,
    { timeout: 60_000 },
  );
  check(
    !existsSync(join(stack.workspace, "private-ui-write.txt")),
    "the private chat wrote into its workspace",
  );
  await page.getByText("Private chat", { exact: true }).first().waitFor();
  check(
    (await page.getByText("Read-only", { exact: true }).count()) > 0 &&
      !(await page.getByText("Full access", { exact: true }).count()),
    "the open private chat's composer should say its workspace is read-only",
  );
  const directories = privateSessionDirectories(stack, chat.id);
  check(
    directories.length === 1,
    `expected one private directory, found ${directories.length}`,
  );
  checkNoTraces(stack, codeword, [directories[0], join(stack.database, "..")]);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "private-chat.png"),
      fullPage: false,
    });

  await page.getByRole("button", { name: "Done", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Finish and delete this private chat?",
  });
  await dialog.waitFor();
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, "private-chat-done.png"),
      fullPage: false,
    });
  const [done] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/chats/${chat.id}/done`,
    ),
    dialog
      .getByRole("button", { name: "Delete for good", exact: true })
      .click(),
  ]);
  check(done.ok(), `Done answered ${done.status()}`);
  const result = await done.json();
  check(
    result.devicePending === false,
    `the online device did not confirm: ${JSON.stringify(result)}`,
  );
  await page.getByText("Private chat deleted").first().waitFor();
  await until(
    () => page.url(),
    (url) => !url.includes(chat.id),
    15_000,
    "the page stayed on the deleted chat",
  );
  const status = await stack
    .ownerRequest("GET", `/api/agent-sessions/${chat.id}`)
    .then(
      () => "still readable",
      (error) => (/-> 404/.test(error.message) ? "" : error.message),
    );
  check(status === "", `the deleted chat: ${status}`);
  const listed = await stack.ownerRequest(
    "GET",
    `/api/agent-sessions?workspaceId=${project.id}`,
  );
  const rows = Array.isArray(listed) ? listed : (listed?.sessions ?? []);
  check(
    !rows.some((row) => row.id === chat.id),
    "the deleted chat is still listed",
  );
  check(
    !(await page.getByText(codeword).count()),
    "the page still shows the deleted chat",
  );
  check(!existsSync(directories[0]), "the private directory survived Done");
  checkNoTraces(stack, codeword);
  console.log(
    "✔ private-chat: composer toggle, read-only workspace (WRITE_DENIED), lock, Done deleted it on Server and device with no trace left",
  );
}
