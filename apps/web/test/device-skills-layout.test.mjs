import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({ language: null });
const { DeviceSkills } =
  await import("../src/features/devices/device-skills.tsx");

test("device skills list comes first; scan folders are edited in a dialog", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const device = { id: "dev", label: "Mac", status: "connected", owned: true };
  const roots = [{ path: "~/.claude/skills", isDefault: true }];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ roots, skills: [] }), { status: 200 });
  try {
    await act(async () =>
      root.render(
        createElement(DeviceSkills, {
          device,
          roots,
          workspaces: [],
          onChanged: async () => {},
        }),
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    // No folder editor on the page itself.
    assert.equal(
      container.querySelector('input[aria-label="Add skill directory"]'),
      null,
    );
    const heading = container.querySelector(".fdy-skill-catalog-heading");
    const open = [...heading.querySelectorAll("button")].find((b) =>
      b.textContent.startsWith("Scan folders"),
    );
    assert.match(open.textContent, /Scan folders \(1\)/);
    assert.ok(
      [...heading.querySelectorAll("button")].some(
        (b) => b.textContent === "Scan now",
      ),
      "Scan now is in the heading",
    );
    await act(async () => open.click());
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog, "the folders dialog opens");
    assert.match(dialog.textContent, /~\/\.claude\/skills/);
    assert.ok(dialog.querySelector('input[aria-label="Add skill directory"]'));
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
  }
});
