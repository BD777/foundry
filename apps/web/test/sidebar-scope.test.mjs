import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

import { setupDom } from "./harness/dom.mjs";
import { flushRadixTimers } from "./radix-cleanup.mjs";
const { window, createRoot } = await setupDom({
  url: "https://foundry.example/",
  language: null,
  // Pointing at the Pending entry reads its list ahead (live/).
  stubEventSource: true,
  extraKeys: [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLFormElement",
    "MutationObserver",
    "ResizeObserver",
    "CustomEvent",
    "Event",
    "SubmitEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "NodeFilter",
    "DOMRect",
  ],
});

globalThis.fetch = async () =>
  new Response("{}", {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
const { AppSidebar } = await import("../src/app/app-sidebar.tsx");
const { AccountsGate } = await import("../src/app/accounts-gate.tsx");
const { navSections, withAccountNav, workspaceScopedViews } =
  await import("../src/app/navigation.ts");
const { CompactLocationSwitcher } =
  await import("../src/features/workspaces/compact-location-switcher.tsx");
const { i18n } = await import("../src/i18n/index.ts");
const { issuesEnabled } = await import("../src/lib/feature-flags.ts");
await i18n.changeLanguage("en");
window.HTMLElement.prototype.scrollIntoView = () => {};
const preferences = {
  sidebarCollapsed: false,
  themeMode: "light",
  toggleThemeMode() {},
  toggleSidebarCollapsed() {},
};
async function mounted(props = {}, role = "member") {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        user: { id: "synthetic", username: "synthetic", role, locale: "en" },
      }),
      { headers: { "content-type": "application/json" } },
    );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const selected = [];
  await act(async () =>
    root.render(
      createElement(
        AccountsGate,
        null,
        createElement(AppSidebar, {
          activeView: "assistant",
          assistantName: "Assistant",
          interfaceMode: "full",
          counts: { review: 2, running: 3, activeSkills: 5, pending: 0 },
          onNavSelect: (id) => selected.push(id),
          onNotice() {},
          preferences,
          workspaceName: "Alpha",
          workspaceSelector: createElement(
            "button",
            { "data-test-selector": true },
            "Alpha",
          ),
          ...props,
        }),
      ),
    ),
  );
  return {
    container,
    selected,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
// Nothing a test leaves held in the live store keeps the process alive.
afterEach(async () => (await import("../src/live/index.ts")).liveStore.clear());

test("selector belongs only to Workspace; global navigation works without a workspace", async () => {
  const v = await mounted({ workspaceName: "" });
  assert.deepEqual(
    [...v.container.querySelectorAll("[data-section-id]")].map(
      (e) => e.dataset.sectionId,
    ),
    ["yours", "workspace", "manage"],
  );
  // The workspace's scope is bounded on both sides by global entries.
  assert.deepEqual(
    [...v.container.querySelectorAll(".fdy-sidebar-scope-divider")].map(
      (divider) => [
        divider.previousElementSibling.dataset.sectionId,
        divider.nextElementSibling.dataset.sectionId,
      ],
    ),
    [
      ["yours", "workspace"],
      ["workspace", "manage"],
    ],
  );
  assert.equal(
    v.container
      .querySelector("[data-test-selector]")
      .closest("[data-section-id]").dataset.sectionId,
    "workspace",
  );
  assert.equal(
    v.container
      .querySelector(".fdy-sidebar-brand")
      .textContent.includes("Alpha"),
    false,
  );
  for (const b of v.container.querySelectorAll(
    '[data-section-id="manage"] [data-nav-id], [data-section-id="yours"] [data-nav-id]',
  )) {
    assert.equal(b.disabled, false);
    assert.equal(workspaceScopedViews.has(b.dataset.navId), false);
    await act(async () => b.click());
    assert.equal(v.selected.at(-1), b.dataset.navId);
  }
  assert.equal(v.container.querySelector('[data-nav-id="members"]'), null);
  await v.close();
});

test("the assistant is one dynamic entry in Yours, without a section or a settings row", async () => {
  const v = await mounted({ assistantName: "ByteWork" });
  assert.equal(
    v.container.querySelector('[data-section-id="assistant"]'),
    null,
  );
  assert.equal(
    v.container.querySelector('[data-nav-id="assistantSettings"]'),
    null,
  );
  // Needs you, items and the assistant are the person's own section, first.
  const yours = v.container.querySelector("[data-section-id]");
  assert.equal(yours.dataset.sectionId, "yours");
  assert.equal(yours.querySelector(".fdy-sidebar-section-header"), null);
  assert.deepEqual(
    [...yours.querySelectorAll("[data-nav-id]")].map((b) => b.dataset.navId),
    ["pending", "items", "assistant"],
  );
  assert.equal(
    yours.querySelector('[data-nav-id="items"]').title,
    "Global · Items",
  );
  const assistant = yours.querySelector('[data-nav-id="assistant"]');
  assert.match(assistant.textContent, /ByteWork/);
  assert.match(assistant.title, /^Assistant: ByteWork · /);
  assert.match(
    assistant.querySelector("svg").getAttribute("class"),
    /sparkles/,
  );
  await v.close();
});

test("the assistant's settings view keeps the Assistant entry current", async () => {
  const v = await mounted({ activeView: "assistantSettings" });
  assert.equal(
    v.container.querySelector('[aria-current="page"]').dataset.navId,
    "assistant",
  );
  await v.close();
});

test("the dynamic assistant entry remains available when collapsed", async () => {
  const v = await mounted({
    assistantName: "ByteWork",
    preferences: { ...preferences, sidebarCollapsed: true },
  });
  assert.equal(
    v.container.querySelector(".fdy-sidebar").dataset.collapsed,
    "true",
  );
  const assistant = v.container.querySelector('[data-nav-id="assistant"]');
  assert.ok(assistant);
  assert.equal(assistant.getAttribute("aria-label"), "Open ByteWork");
  await v.close();
});

test("simple interface omits workspace controls and preserves account roles", async () => {
  const v = await mounted({ interfaceMode: "simple" }, "admin");
  for (const selector of [
    '[data-section-id="workspace"]',
    "[data-test-selector]",
    '[data-nav-id="devices"]',
    ".fdy-sidebar-scope-divider",
  ])
    assert.equal(v.container.querySelector(selector), null);
  for (const id of ["members", "account"])
    assert.ok(v.container.querySelector(`[data-nav-id="${id}"]`));
  await v.close();
});
test("while Issues are hidden the sidebar has no Issues entry", async (t) => {
  if (issuesEnabled)
    return t.skip("Issues are shown (src/lib/feature-flags.ts)");
  const v = await mounted();
  assert.equal(v.container.querySelector('[data-nav-id="issues"]'), null);
  for (const id of ["workspace", "chats"])
    assert.ok(v.container.querySelector(`[data-nav-id="${id}"]`));
  await v.close();
});
test("localized groups retain identity, selected state and live counts", async (t) => {
  if (!issuesEnabled)
    return t.skip("Issues are hidden (src/lib/feature-flags.ts)");
  const v = await mounted({ activeView: "issue" });
  const workspace = v.container.querySelector('[data-section-id="workspace"]');
  const issues = v.container.querySelector('[data-nav-id="issues"]');
  assert.equal(issues.getAttribute("aria-current"), "page");
  assert.equal(issues.querySelector("b").textContent, "2");
  assert.equal(issues.querySelector("i").textContent, "3");
  await act(async () => i18n.changeLanguage("zh-CN"));
  assert.equal(
    v.container.querySelector('[data-section-id="workspace"]').dataset
      .sectionId,
    workspace.dataset.sectionId,
  );
  assert.match(v.container.textContent, /助理设置/);
  assert.match(v.container.textContent, /全局管理/);
  assert.match(issues.title, /Alpha/);
  await v.close();
  await i18n.changeLanguage("en");
  const localized = navSections.map((s) => ({ ...s, label: "translated" }));
  assert.ok(
    withAccountNav(localized, "admin")
      .find((s) => s.id === "manage")
      .items.some((i) => i.id === "members"),
  );
});
test("location entry describes actual context and offline without invented device", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  for (const status of ["connected", "disconnected"]) {
    await act(async () =>
      root.render(
        createElement(CompactLocationSwitcher, {
          collapsed: true,
          workspace: { name: "Long workspace name" },
          device: { label: "Actual device", status },
          onBrowse() {},
        }),
      ),
    );
    const b = container.querySelector("button");
    assert.match(
      b.getAttribute("aria-label"),
      /Long workspace name.*Actual device/,
    );
    assert.equal(
      container.querySelector(".fdy-location-entry-rows").firstElementChild
        .textContent,
      "Long workspace name",
    );
    if (status !== "connected") assert.match(b.title, /offline/i);
  }
  await act(async () =>
    root.render(createElement(CompactLocationSwitcher, { onBrowse() {} })),
  );
  assert.equal(container.querySelector(".fdy-location-entry-device"), null);
  await act(async () => root.unmount());
  container.remove();
});

test("arrow navigation includes the section selector and all global entries", async () => {
  const v = await mounted();
  const buttons = [...v.container.querySelectorAll(".fdy-sidebar-nav button")];
  await act(async () => buttons[0].focus());
  const browserShortcut = new KeyboardEvent("keydown", {
    key: "ArrowLeft",
    altKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => buttons[0].dispatchEvent(browserShortcut));
  assert.equal(browserShortcut.defaultPrevented, false);
  assert.equal(document.activeElement === buttons[0], true);
  for (let n = 1; n < buttons.length; n++) {
    await act(async () =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      ),
    );
    assert.equal(document.activeElement === buttons[n], true);
  }
  await act(async () =>
    document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    ),
  );
  assert.equal(document.activeElement === buttons[0], true);
  await v.close();
});

test("height-only viewport changes do not pull focus or scrolling back to navigation", async () => {
  let reveals = 0;
  const original = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = () => reveals++;
  try {
    const v = await mounted();
    const before = reveals;
    assert.ok(before > 0);
    await act(async () => window.dispatchEvent(new Event("resize")));
    assert.equal(reveals, before);
    await v.close();
  } finally {
    window.HTMLElement.prototype.scrollIntoView = original;
  }
});

test("brand controls form an accessible function group outside navigation", async () => {
  const v = await mounted({
    preferences: { ...preferences, sidebarCollapsed: true },
  });
  const group = v.container.querySelector(".fdy-sidebar-brand-actions");
  assert.equal(group.getAttribute("role"), "group");
  assert.equal(group.getAttribute("aria-label"), "Interface controls");
  assert.equal(group.closest("nav"), null);
  const buttons = [...group.querySelectorAll("button")];
  assert.equal(buttons.length, 3);
  assert.ok(buttons.every((b) => b.getAttribute("aria-label") && b.title));
  await v.close();
});

test("narrow navigation opens the current page in a left drawer and closes on selection", async () => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  window.happyDOM.setViewport({ width: 390, height: 844 });
  const v = await mounted({ activeView: "assistantSettings" });
  try {
    const trigger = v.container.querySelector(".fdy-mobile-bar button");
    assert.equal(trigger.getAttribute("aria-label"), "Menu");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    // A pointer click focuses the button in a browser; happy-dom's click does not.
    trigger.focus();
    await act(async () => trigger.click());

    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.equal(dialog.dataset.side, "left");
    assert.ok(dialog.querySelector('[data-nav-id="devices"]'));
    assert.equal(
      dialog.querySelector('[aria-current="page"]').dataset.navId,
      "assistant",
    );
    assert.equal(trigger.getAttribute("aria-expanded"), "true");

    await act(async () =>
      dialog.querySelector('[data-nav-id="devices"]').click(),
    );
    assert.equal(v.selected.at(-1), "devices");
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    // Radix returns focus to the opener in a zero-delay timer queued as the dialog
    // unmounts; run it before looking. Compare as booleans: a failed assert.equal on
    // two DOM elements spends a minute formatting them.
    await flushRadixTimers(window);
    assert.equal(document.activeElement === trigger, true);
  } finally {
    await v.close();
    window.happyDOM.setViewport({ width, height });
  }
});
