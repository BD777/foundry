import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/needs-you",
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { PendingSourceLine } =
  await import("../src/features/pending/pending-source-line.tsx");

const hour = 3_600_000;
const request = (createdAt) => ({
  id: "pnd_1",
  workspaceId: "ws_1",
  sessionId: "sess_1",
  sessionTitle: "Fix the export",
  createdAt,
});

async function render(item) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(PendingSourceLine, { item, questionRequest: true }),
    ),
  );
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("a Needs you card header shows the request's age in the compact format", async () => {
  const createdAt = new Date(Date.now() - 11 * hour - 60_000).toISOString();
  const page = await render(request(createdAt));
  const time = page.container.querySelector("time");
  assert.equal(time.textContent, "11h");
  assert.equal(time.getAttribute("datetime"), createdAt);
  assert.ok(time.getAttribute("title"));
  assert.match(page.container.textContent, /From\s*Fix the export/);
  assert.doesNotMatch(page.container.textContent, /ago/);
  await page.unmount();

  await i18n.changeLanguage("zh-CN");
  const zh = await render(request(createdAt));
  assert.equal(zh.container.querySelector("time").textContent, "11小时");
  await zh.unmount();
  await i18n.changeLanguage("en");
});
