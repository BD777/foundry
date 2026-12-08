import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/model-providers/guides",
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { ModelGuidesSection } =
  await import("../src/features/profiles/model-guides-section.tsx");

const updatedAt = new Date(Date.now() - 17 * 3_600_000 - 60_000).toISOString();
globalThis.fetch = async () =>
  new Response(
    JSON.stringify({
      guides: [
        {
          id: "haiku",
          displayName: "Haiku",
          revision: 2,
          aliasCount: 3,
          summary: "Cheap and quick.",
          taskBullets: [],
          updatedAt,
          updatedBy: { userId: "user_1", name: "e2e-alice" },
        },
      ],
      taskTypes: [],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

test("a model guide row shows when it was updated in the compact format, with the full time on hover (DEV-397b)", async () => {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(createElement(ModelGuidesSection, { servers: [], agents: [] })),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  const row = [...container.querySelectorAll("small")].find((node) =>
    node.textContent.startsWith("Updated"),
  );
  assert.ok(row, container.textContent);
  assert.equal(row.textContent, "Updated 17h by e2e-alice");
  assert.ok(row.getAttribute("title"));
  await act(async () => root.unmount());
});
