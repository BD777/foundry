import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const { recentAssistantSessions } =
  await import("../src/features/personal-agent/assistant-model.ts");
const { toolHandoffs, viewHandoff } =
  await import("../src/components/conversation/turn-handoffs.ts");
const { groupPendingItems, pendingPrimary } =
  await import("../src/features/pending/pending-model.ts");

test("recentAssistantSessions orders by immutable createdAt even if an old session gets a newer startedAt", () => {
  const oldSessionWokenLater = {
    id: "sess_1796021312532311853",
    workspaceId: "ws_pa",
    role: "personal_agent",
    status: "failed",
    createdAt: "2026-11-30T06:48:32Z",
    startedAt: "2026-12-04T17:34:37Z",
    lastActivityAt: "2026-12-04T17:34:49Z",
  };
  const newerChat = {
    id: "sess_1796404925560576092",
    workspaceId: "ws_pa",
    role: "personal_agent",
    status: "completed",
    createdAt: "2026-12-04T17:22:05Z",
    startedAt: "2026-12-04T17:30:49Z",
    lastActivityAt: "2026-12-04T17:31:43Z",
  };
  const ordered = recentAssistantSessions([oldSessionWokenLater, newerChat], 3);
  assert.deepEqual(
    ordered.map((s) => s.id),
    [oldSessionWokenLater.id, newerChat.id],
  );
});

test("toolHandoffs parses update_list steer as a clickable item handoff and ignores regular updates", () => {
  const handoffs = toolHandoffs([
    {
      id: "step_1",
      callId: "call_update",
      text: [
        "mcp__foundry__update_list",
        "```json",
        JSON.stringify({ op: "update", item: { id: "pai_1", summary: "ok" } }),
        "```",
      ].join("\n\n"),
    },
    {
      id: "step_2",
      callId: "call_steer",
      text: [
        "mcp__foundry__update_list",
        "```json",
        JSON.stringify({
          op: "steer",
          item: { id: "pai_42", instruction: "Switch model and re-verify." },
        }),
        "```",
        "Result",
        "```json",
        JSON.stringify({
          status: "applied",
          itemId: "pai_42",
          delivery: "delivered",
          item: { id: "pai_42", text: "语文智能改卷" },
        }),
        "```",
      ].join("\n\n"),
    },
  ]);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].kind, "steer_item");
  assert.equal(handoffs[0].itemId, "pai_42");
  const view = viewHandoff(handoffs[0], {
    item: (id) => (id === "pai_42" ? "语文智能改卷（最新）" : undefined),
  });
  assert.equal(view.itemId, "pai_42");
  assert.equal(view.itemTitle, "语文智能改卷（最新）");
  assert.equal(view.status, "delivered");
});

test("reminders and daily digests group under their assistant in Needs you with no reply box", () => {
  const base = {
    assistantId: "asst_1",
    assistantName: "Assistant",
    workspaceId: "ws_pa",
    state: "open",
    handler: "person",
    createdAt: "2026-12-05T09:00:00Z",
    updatedAt: "2026-12-05T09:00:00Z",
    occurrences: 1,
  };
  const reminder = {
    ...base,
    id: "pend_rem",
    source: "reminder",
    title: "Pay rent",
    excerpt: "Reminder due (09:00): Pay rent",
    itemId: "pai_rent",
    itemText: "Pay rent",
  };
  const digest = {
    ...base,
    id: "pend_dig",
    source: "digest",
    title: "Daily digest · 2026-12-05",
    excerpt: "Open on the person's list:\n- Pay rent",
  };
  const groups = groupPendingItems(
    [reminder, digest],
    "open",
    "Untitled chat",
    "Personal",
    "Assistant",
    "For your information",
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "assistant:asst_1");
  assert.equal(groups[0].title, "Assistant");
  assert.equal(groups[0].items.length, 2);
  assert.equal(pendingPrimary(reminder), "none");
  assert.equal(pendingPrimary(digest), "none");
});
