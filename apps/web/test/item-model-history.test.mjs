import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/items",
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { ItemModelHistory } =
  await import("../src/features/personal-agent/item-model-history.tsx");

async function render(histories) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(ItemModelHistory, {
        itemId: "pai_1",
        histories,
        helpers: [],
      }),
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

test("a helper's model record names the model and says when no effort was chosen", async () => {
  const page = await render([
    {
      sessionId: "sess_helper",
      current: {
        runtime: "claude",
        profileId: "limen_default",
        profileLabel: "Limen · default",
        model: "haiku",
      },
      switches: [],
    },
  ]);
  const text = page.container.textContent;
  assert.match(text, /haiku/);
  assert.match(text, /Default effort/);
  assert.doesNotMatch(text, /Runtime default/);
  assert.match(text, /Limen · default/);
  assert.doesNotMatch(text, /limen_default/);
  await page.unmount();

  const chosen = await render([
    {
      sessionId: "sess_helper",
      current: { runtime: "claude", model: "haiku", effort: "low" },
      switches: [],
    },
  ]);
  assert.match(chosen.container.textContent, /haiku/);
  assert.match(chosen.container.textContent, /low/);
  assert.doesNotMatch(chosen.container.textContent, /Default effort/);
  await chosen.unmount();
});
