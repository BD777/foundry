import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom();
const { ProcessDisclosure } =
  await import("../src/components/conversation/process-disclosure.tsx");
const { i18n } = await import("../src/i18n/index.ts");

test("a Session failed row expands with the shared disclosure control", async () => {
  await i18n.changeLanguage("en");
  const detail =
    "API Error: Request rejected (429) · upstream account quota usage limit has been reached; an account becomes available again at 07:42 UTC";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(ProcessDisclosure, {
          items: [{ id: "failure", title: "Session failed", detail }],
          text: "Processed",
          title: "Processed",
        }),
      ),
    );
    const group = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Processed"),
    );
    assert.ok(group);
    await act(async () => group.click());

    const row = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Session failed"),
    );
    assert.ok(row);
    assert.equal(row.tagName, "BUTTON");
    assert.equal(row.getAttribute("aria-expanded"), "false");
    await act(async () => row.click());
    assert.equal(row.getAttribute("aria-expanded"), "true");
    const expanded = container.querySelector(".select-text");
    assert.ok(expanded);
    assert.match(
      expanded.textContent ?? "",
      /upstream account quota usage limit/,
    );

    await act(async () => row.click());
    assert.equal(row.getAttribute("aria-expanded"), "false");
    assert.equal(container.querySelector(".select-text"), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await i18n.changeLanguage("en");
  }
});
