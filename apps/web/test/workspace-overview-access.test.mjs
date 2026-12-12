import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

import { setupDom } from "./harness/dom.mjs";
const { window, createRoot } = await setupDom({
  url: "https://foundry.example/",
  language: null,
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

const { WorkspaceOverview } =
  await import("../src/features/workspaces/index.ts");

globalThis.fetch = async (url) =>
  new Response(
    JSON.stringify(
      String(url).endsWith("/services") ? [] : { repositories: [] },
    ),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );

async function renderOverview(accessRole, deviceConnection = "online") {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(WorkspaceOverview, {
        workspace: {
          id: "ws_1",
          name: "Shared",
          localPath: "/w",
          baseline: "main",
          contextSummary: "",
          acceptedCount: 0,
          resolvedCount: 0,
          accessRole,
        },
        deviceConnection,
        acceptedCount: 0,
      }),
    ),
  );
  const button = (label) =>
    [...container.querySelectorAll("button")].find((item) =>
      item.textContent.includes(label),
    );
  return {
    container,
    button,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("a viewer may refresh status but not rescan, and sees why", async () => {
  const view = await renderOverview("viewer");
  assert.equal(view.button("Rescan repositories").disabled, true);
  assert.equal(view.button("Refresh status").disabled, false);
  assert.match(
    view.container.textContent,
    /You are a Viewer in this workspace; this needs Member or higher\./,
  );
  await view.cleanup();
});

test("a member may rescan", async () => {
  const view = await renderOverview("member");
  assert.equal(view.button("Rescan repositories").disabled, false);
  assert.doesNotMatch(view.container.textContent, /needs Member/);
  await view.cleanup();
});

test("a reconnecting device is not offline and its inspection actions are disabled", async () => {
  const view = await renderOverview("member", "reconnecting");
  assert.match(view.container.textContent, /Device reconnecting…/);
  assert.doesNotMatch(view.container.textContent, /Device offline/);
  assert.equal(view.button("Refresh status").disabled, true);
  assert.equal(view.button("Rescan repositories").disabled, true);
  assert.match(view.container.textContent, /usually recovers within seconds/);
  await view.cleanup();
});
