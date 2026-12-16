import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { installScopedDom } from "./harness/dom.mjs";

const entries = [
  {
    id: "e1",
    isDirectory: true,
    name: "第十届辩论赛_半决赛",
    path: "第十届辩论赛_半决赛",
  },
  {
    id: "e2",
    isDirectory: false,
    name: "资料.md",
    path: "资料.md",
    size: 12,
  },
  {
    id: "e3",
    isDirectory: false,
    link: "outside",
    name: "away",
    path: "away",
  },
];

async function mountBrowser(t, actions) {
  const dom = await installScopedDom(t, {
    fetch: async (input) => {
      const url = new URL(String(input), "https://foundry.example");
      return new Response(
        JSON.stringify(
          url.pathname === "/api/workspace-files/tree" ? entries : {},
        ),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  const { WorkspaceDirectoryBrowser } =
    await import("../src/components/workspace/workspace-directory-browser.tsx");
  const view = await dom.mount(
    createElement(WorkspaceDirectoryBrowser, {
      actions,
      onSelectFile: () => {},
      workspaceId: "w1",
    }),
    { radix: true },
  );
  for (
    let wait = 0;
    wait < 40 && !view.container.querySelector('[data-kind="file"]');
    wait += 1
  )
    await dom.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  return { ...dom, ...view };
}

const rowNamed = (container, name) =>
  [...container.querySelectorAll("[data-kind]")].find((node) =>
    node.textContent.includes(name),
  );

test("a right click on a Source file or folder opens the row's own menu", async (t) => {
  const chosen = [];
  const { act, container, document } = await mountBrowser(t, (entry) =>
    entry.link === "outside"
      ? []
      : [
          {
            key: "download",
            label: entry.isDirectory ? "Download zip" : "Download",
            onSelect: () => chosen.push(entry.path),
          },
        ],
  );
  const labels = () =>
    [...document.querySelectorAll('[role="menuitem"]')].map((node) =>
      node.textContent.trim(),
    );
  const rightClick = async (row) => {
    const event = new window.MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      cancelable: true,
      clientX: 4,
      clientY: 4,
    });
    await act(async () => row.parentElement.dispatchEvent(event));
    return event;
  };
  const choose = (label) =>
    act(async () =>
      [...document.querySelectorAll('[role="menuitem"]')]
        .find((node) => node.textContent.trim() === label)
        .click(),
    );

  const file = rowNamed(container, "资料.md");
  const fileEvent = await rightClick(file);
  // The browser's own menu stays closed.
  assert.equal(fileEvent.defaultPrevented, true);
  assert.deepEqual(labels(), ["Download"]);
  await choose("Download");

  const folder = rowNamed(container, "第十届辩论赛_半决赛");
  await rightClick(folder);
  assert.deepEqual(labels(), ["Download zip"]);
  await choose("Download zip");
  assert.deepEqual(chosen, ["资料.md", "第十届辩论赛_半决赛"]);

  // A row with no actions has no menu and no "…" button.
  const away = rowNamed(container, "away");
  assert.equal(
    away.parentElement.querySelector('[aria-label^="Actions for"]'),
    null,
  );
  assert.ok(
    file.parentElement.querySelector('[aria-label="Actions for 资料.md"]'),
  );
});
