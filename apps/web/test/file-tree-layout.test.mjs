import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { installScopedDom } from "./harness/dom.mjs";

const longName =
  "a_very_long_file_name_that_will_never_fit_in_a_narrow_panel_at_all.report.md";
const deepItems = [
  {
    id: "d1",
    path: "recon/_work/raw_out_1209/real_samples/cards/a/b/card_A_DELETE.json",
  },
  {
    id: "d2",
    path: `recon/_work/raw_out_1209/real_samples/cards/a/b/${longName}`,
  },
  { id: "d6", path: "recon/_work/raw_out_1209/real_samples/cards/c.json" },
  { id: "d7", path: "recon/_work/raw_out_1209/ppe/p.json" },
  { id: "d3", path: "recon/_work/drafts_1208/notes.md" },
  { id: "d4", path: "recon/README.md" },
  { id: "d5", path: "top.md" },
];

const pointerDown = (node) =>
  node.dispatchEvent(
    new window.PointerEvent("pointerdown", { bubbles: true, button: 0 }),
  );

async function mountTree(t, props = {}) {
  const dom = await installScopedDom(t);
  const { FileTree } = await import("../src/components/ui/file-tree.tsx");
  const view = await dom.mount(
    createElement(FileTree, {
      "aria-label": "Files",
      onSelect: () => {},
      roots: [{ id: "workspace", label: "Workspace", items: deepItems }],
      ...props,
    }),
    { radix: true },
  );
  return { ...dom, ...view };
}

const rows = (container) => [
  ...container.querySelectorAll(".fdy-file-tree-row"),
];
const rowOf = (container, name) =>
  rows(container).find(
    (row) => row.querySelector(".fdy-file-tree-name")?.textContent === name,
  );
const openAll = async (act, container) => {
  // 5 files: the tree starts open, deep rows included.
  assert.ok(rows(container).length > 5);
};

test("a deep tree keeps one guide per level, with no depth cap", async (t) => {
  const { container, act } = await mountTree(t);
  await openAll(act, container);
  const depths = rows(container).map((row) => Number(row.dataset.depth));
  assert.ok(Math.max(...depths) >= 5, "the fixture reaches five levels");
  for (const row of rows(container)) {
    const guides = row.querySelectorAll(".fdy-file-tree-guides > span");
    assert.equal(guides.length, Number(row.dataset.depth));
    // Depth is drawn by the guides, not by padding that stops growing.
    assert.ok(row.classList.contains("pl-1"));
  }
});

test("a chain of folders holding one folder is one row, in VS Code's spelling", async (t) => {
  const { container } = await mountTree(t);
  const names = rows(container)
    .filter((row) => row.dataset.kind === "folder")
    .map((row) => row.querySelector(".fdy-file-tree-name").textContent);
  // recon holds a file too, so it stays a row; a folder holding only
  // folders joins its child: cards holds a folder and a file, so it stays.
  assert.deepEqual(names, [
    "recon",
    "_work",
    "drafts_1208",
    "raw_out_1209",
    "ppe",
    "real_samples / cards",
    "a / b",
  ]);
  const chain = rows(container).find(
    (row) =>
      row.querySelector(".fdy-file-tree-name")?.textContent ===
      "real_samples / cards",
  );
  // The tooltip is the chain's real, relative path.
  assert.equal(
    chain.getAttribute("title"),
    "recon/_work/raw_out_1209/real_samples/cards",
  );
});

test("a long file name truncates its stem and keeps its extension and path", async (t) => {
  const { container } = await mountTree(t);
  const long = rows(container).find((row) =>
    row.getAttribute("title")?.endsWith(".report.md"),
  );
  const name = long.querySelector(".fdy-file-tree-name");
  const [stem, extension] = name.children;
  assert.ok(stem.classList.contains("truncate"));
  assert.ok(stem.classList.contains("min-w-0"));
  assert.equal(extension.textContent, ".md");
  assert.ok(
    extension.classList.contains("flex-none"),
    "the extension never shrinks",
  );
  assert.equal(
    long.getAttribute("title"),
    "recon/_work/raw_out_1209/real_samples/cards/a/b/a_very_long_file_name_that_will_never_fit_in_a_narrow_panel_at_all.report.md",
  );
  // A name without an extension is one truncating span.
  assert.equal(
    rowOf(container, "README.md").querySelector(".fdy-file-tree-name").children
      .length,
    2,
  );
});

test("rows without actions have no menu", async (t) => {
  const { container } = await mountTree(t);
  assert.equal(container.querySelector('[aria-label^="Actions for"]'), null);
});

test("rows with actions get a visible '…' button", async (t) => {
  const { container } = await mountTree(t, {
    actions: (target) => [
      {
        key: "download",
        label: target.kind === "file" ? "Download" : "Download zip",
        onSelect: () => {},
      },
    ],
  });
  const button = container.querySelector(
    '[aria-label="Actions for card_A_DELETE.json"]',
  );
  assert.ok(button);
  // The row owns the keyboard path to the menu: the button is out of Tab order.
  assert.equal(button.getAttribute("tabindex"), "-1");
  // Touch and narrow screens keep it shown and keep the room for it.
  assert.match(button.parentElement.className, /pointer-coarse:opacity-100/);
  assert.match(button.parentElement.className, /max-\[480px\]:opacity-100/);
  assert.match(rows(container)[0].className, /pointer-coarse:pr-8/);
});

test("the context menu opens by right click, Shift+F10 and the context-menu key, with each row's target", async (t) => {
  const chosen = [];
  const { container, act, document } = await mountTree(t, {
    actions: (target) => [
      {
        key: "download",
        label: target.kind === "file" ? "Download" : "Download zip",
        onSelect: () => chosen.push(target),
      },
    ],
  });
  const labels = () =>
    [...document.querySelectorAll('[role="menuitem"]')].map((node) =>
      node.textContent.trim(),
    );
  const choose = (label) =>
    act(async () =>
      [...document.querySelectorAll('[role="menuitem"]')]
        .find((node) => node.textContent.trim() === label)
        .click(),
    );

  // Mouse: a file, then a folder (its path is the chain's deepest folder).
  const file = rowOf(container, "notes.md");
  await act(async () =>
    file.parentElement.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 4,
        clientY: 4,
      }),
    ),
  );
  assert.deepEqual(labels(), ["Download"]);
  await choose("Download");
  assert.equal(chosen[0].kind, "file");
  assert.equal(chosen[0].item.id, "d3");
  assert.equal(chosen[0].path, "recon/_work/drafts_1208/notes.md");
  // Radix returns focus once the menu has gone; compare as booleans (a
  // failed element comparison takes a minute to print).
  for (let wait = 0; wait < 40 && document.activeElement !== file; wait += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  assert.ok(document.activeElement === file, "focus returns to the row");

  const folder = rowOf(container, "real_samples / cards");
  await act(async () =>
    folder.parentElement.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 4,
        clientY: 4,
      }),
    ),
  );
  assert.deepEqual(labels(), ["Download zip"]);
  await choose("Download zip");
  assert.deepEqual(
    [chosen[1].kind, chosen[1].path, chosen[1].rootId],
    ["folder", "recon/_work/raw_out_1209/real_samples/cards", "workspace"],
  );

  // Keyboard: Shift+F10 and the context-menu key on the focused row.
  for (const init of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
    await act(async () => file.focus());
    await act(async () =>
      file.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      ),
    );
    assert.deepEqual(labels(), ["Download"], JSON.stringify(init));
    await act(async () =>
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    assert.deepEqual(labels(), []);
  }
});

test("the '…' button opens the same items for touch", async (t) => {
  const chosen = [];
  const { container, act, document } = await mountTree(t, {
    actions: (target) => [
      {
        key: "download",
        label: "Download",
        onSelect: () => chosen.push(target.path),
      },
    ],
  });
  const button = container.querySelector('[aria-label="Actions for top.md"]');
  await act(async () => pointerDown(button));
  const item = [...document.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent.trim() === "Download",
  );
  assert.ok(item);
  await act(async () => item.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.deepEqual(chosen, ["top.md"]);
});

test("a filtered tree names each folder by its real path, not its shortened one", async () => {
  const { fileTreeEntries, folderTargetPath } =
    await import("../src/components/ui/file-tree-model.ts");
  const roots = [{ id: "workspace", label: "Workspace", items: deepItems }];
  // 'notes' matches one file: its folders move into the heading prefix.
  const [entry] = fileTreeEntries(roots, "notes");
  assert.equal(entry.prefix, "recon/_work/drafts_1208");
  assert.equal(folderTargetPath(entry.root, "x"), "recon/_work/drafts_1208/x");
  // Unfiltered, there is no shared prefix.
  const [whole] = fileTreeEntries(roots, "");
  assert.equal(folderTargetPath(whole.root, "recon/_work"), "recon/_work");
  // Absolute paths keep their root slash, with or without a shared folder.
  const outside = {
    id: "o",
    label: "Outside",
    items: [
      { id: "1", path: "/tmp/a/x.md" },
      { id: "2", path: "/home/b/y.md" },
    ],
  };
  assert.equal(folderTargetPath(outside, "tmp/a"), "/tmp/a");
});
