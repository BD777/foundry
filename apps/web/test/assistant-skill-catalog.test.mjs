import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom({ stubEventSource: true });
const { ComposerInput } =
  await import("../src/components/ui/message-composer.tsx");
const { useAssistantSkillPicker } =
  await import("../src/features/personal-agent/use-assistant-skill-picker.ts");
const { setAssistantSkillCatalogAccount } =
  await import("../src/lib/assistant-skill-catalog.ts");

const agent = { userId: "alice", id: "assistant", workspaceId: "home" };
const catalog = {
  workspaceId: "home",
  runtime: "codex",
  native: [{ id: "native", name: "check", description: "" }],
  projects: [{ id: "p", name: "Project Docs", skills: [] }],
};

function Input({ value }) {
  const picker = useAssistantSkillPicker(
    agent,
    undefined,
    undefined,
    true,
    () => {},
  );
  return createElement(ComposerInput, {
    value,
    onChange() {},
    onSubmit() {},
    slashPicker: picker,
  });
}

test("prefetch deduplicates live composers and keeps loading out of the empty state", async () => {
  const reads = [];
  globalThis.fetch = (_path, init) =>
    new Promise((resolve) => reads.push({ resolve, headers: init.headers }));
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  const render = async (query) =>
    act(async () => {
      root.render(
        createElement(
          "div",
          {},
          createElement(Input, { value: query }),
          createElement(Input, { value: "/check" }),
        ),
      );
      for (const textarea of host.querySelectorAll("textarea")) {
        textarea.setSelectionRange(
          textarea.value.length,
          textarea.value.length,
        );
        textarea.dispatchEvent(
          new window.KeyboardEvent("keyup", { bubbles: true }),
        );
      }
    });
  const menu = () => host.querySelector(".fdy-slash-menu")?.textContent ?? "";
  try {
    await render("@pro");
    await render("@pro");
    assert.equal(reads.length, 1);
    assert.match(menu(), /Loading skills/);
    assert.doesNotMatch(menu(), /No skills match/);

    await act(async () =>
      reads[0].resolve(
        Response.json(catalog, { headers: { ETag: '"catalog"' } }),
      ),
    );
    assert.match(menu(), /Project Docs/);

    await render("");
    await render("@other");
    await render("@other");
    assert.match(menu(), /No skills match/);
    assert.equal(reads.length, 1);

    await act(async () => setAssistantSkillCatalogAccount("bob"));
    assert.doesNotMatch(host.textContent, /Project Docs/);
    assert.equal(
      window.localStorage.getItem("foundry:assistant-skill-catalog:v1"),
      null,
    );
  } finally {
    await act(async () => root.unmount());
    setAssistantSkillCatalogAccount(undefined);
    host.remove();
  }
});

test("persisted projects are hidden until the server confirms the catalog ETag", async () => {
  const key = JSON.stringify([
    "alice",
    "assistant",
    "home",
    null,
    null,
    ["assistant"],
  ]);
  const storageKey = "foundry:assistant-skill-catalog:v1";
  window.localStorage.setItem(
    storageKey,
    JSON.stringify({
      userId: "alice",
      entries: { [key]: { catalog, etag: '"catalog"' } },
    }),
  );
  let complete;
  globalThis.fetch = (_path, init) => {
    assert.equal(init.headers["If-None-Match"], '"catalog"');
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Input, { value: "@pro" })));
    assert.doesNotMatch(host.textContent, /Project Docs/);
    await act(async () => complete(new Response(null, { status: 304 })));
    assert.match(host.textContent, /Project Docs/);
  } finally {
    await act(async () => root.unmount());
    setAssistantSkillCatalogAccount(undefined);
    host.remove();
  }
});
