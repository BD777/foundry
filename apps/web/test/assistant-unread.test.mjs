import assert from "node:assert/strict";
import test from "node:test";
import { setupDom } from "./harness/dom.mjs";

const { window } = await setupDom({
  url: "https://foundry.example/",
  language: null,
});
const { navBadge } = await import("../src/app/app-sidebar.tsx");

const counts = (extra) => ({
  review: 0,
  running: 0,
  activeSkills: 0,
  pending: 0,
  assistantUnread: false,
  ...extra,
});

test("an unseen answer marks the assistant entry with a dot, not a count", () => {
  const assistant = { id: "assistant", label: "Assistant" };
  assert.deepEqual(navBadge(assistant, counts({ assistantUnread: true })), {
    dot: true,
  });
  assert.equal(navBadge(assistant, counts({})), undefined);
  assert.deepEqual(navBadge({ id: "pending" }, counts({ pending: 3 })), {
    children: 3,
    tone: "brass",
  });
});
