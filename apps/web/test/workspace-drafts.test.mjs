import { createFeedbackRoot } from "./feedback-root.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { toastGone, toastShown } from "./toast-wait.mjs";
import { setupDom } from "./harness/dom.mjs";

const { window } = await setupDom();
const { WorkspaceDrafts } =
  await import("../src/features/skills/workspace-drafts.tsx");
await import("../src/i18n/index.ts");

test("draft refresh failures remain visible, and drafts offer no Foundry trial", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = await createFeedbackRoot(container);
  const oldFetch = globalThis.fetch;
  let fail = false;
  const writes = [];
  const skill = {
    id: "draft",
    workspaceId: "w",
    executionRootId: "w",
    name: "example",
    relativePath: ".agents/skills/example",
    description: "Test method",
    digest: "abc123",
    libraryRelation: { status: "differs", latestRevision: 4 },
    status: "ready",
    snapshotPath: "/snapshot/SKILL.md",
  };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/api/agents?"))
      return new Response("[]", { status: 200 });
    const method = init?.method ?? "GET";
    if (method !== "GET")
      writes.push({ url: String(url), body: JSON.parse(init.body) });
    if (fail && String(url).endsWith("/refresh"))
      return new Response(JSON.stringify({ error: "worker offline" }), {
        status: 409,
      });
    return new Response(
      JSON.stringify({ enabled: true, supported: true, skills: [skill] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  try {
    await act(async () =>
      root.render(
        createElement(WorkspaceDrafts, { workspaceId: "w", readOnly: false }),
      ),
    );
    assert.match(container.textContent, /example/);
    assert.match(container.textContent, /Differs from library rev 4/);
    assert.ok(
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent === "Publish to library…",
      ).disabled,
    );
    const refresh = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Refresh drafts",
    );
    await act(async () => refresh.click());
    assert.equal(writes[0].url.endsWith("/draft-skills/refresh"), true);
    fail = true;
    await act(async () => refresh.click());
    await toastShown(act, '.fdy-toast[data-tone="error"]');
    assert.match(
      container.querySelector('.fdy-toast[data-tone="error"]').textContent,
      /worker offline/,
    );
    assert.match(container.textContent, /example/);
    assert.ok(
      ![...container.querySelectorAll("button")].some((b) =>
        /trial/i.test(b.textContent),
      ),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = oldFetch;
  }
});
