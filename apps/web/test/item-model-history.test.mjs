import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/items",
  // The history is a live read; nothing streams here.
  stubEventSource: true,
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const { ItemModelHistory } =
  await import("../src/features/personal-agent/item-model-history.tsx");

const reads = [];
async function render(histories) {
  // The history is read when the panel showing it opens.
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "https://foundry.example");
    reads.push(`${url.pathname}${url.search}`);
    return new Response(
      JSON.stringify({
        item: { id: "pai_1" },
        events: [],
        modelHistory: histories,
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(ItemModelHistory, {
        itemId: "pai_1",
        helpers: [
          { sessionId: "sess_helper", status: "done", readOnly: false },
        ],
      }),
    ),
  );
  for (let tries = 0; tries < 50 && !container.textContent; tries += 1)
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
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
  assert.deepEqual(reads, ["/api/personal-agent/items/pai_1?modelHistory=1"]);
  await page.unmount();
  (await import("../src/live/index.ts")).liveStore.clear();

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
