import assert from "node:assert/strict";
import test from "node:test";

const { childChatGroups, childChats } =
  await import("../src/features/chat/context/child-chats.ts");

const work = (id, status = "completed", extra = {}) => ({
  id: `work_${id}`,
  sessionId: "sess_main",
  threadId: "sess_main",
  workspaceId: "ws_1",
  kind: "agent",
  source: "foundry",
  sourceId: `sess_${id}`,
  title: `${id} work`,
  management: "managed",
  desiredState: "enabled",
  updatedAt: "2026-12-29T07:00:00Z",
  observation: { status, at: "2026-12-29T07:00:00Z" },
  allowedActions: [],
  spec: {},
  ...extra,
});
const row = (id, status, activityAt, extra = {}) => ({
  id: `sess_${id}`,
  foundrySessionId: `sess_${id}`,
  title: `${id} chat`,
  status,
  activityAt,
  unread: status === "unread",
  ...extra,
});
const names = (children) =>
  children.map(({ sessionId, state }) => [sessionId.slice(5), state]);

test("children are ordered by what they need, then by activity", () => {
  const items = ["quiet", "new", "run", "ask", "fail", "newer", "stuck"].map(
    (id) => work(id),
  );
  const chats = [
    row("quiet", "idle", "2026-12-29T09:00:00Z"),
    row("new", "unread", "2026-12-29T07:00:00Z"),
    row("newer", "unread", "2026-12-29T08:00:00Z"),
    row("run", "processing", "2026-12-29T06:00:00Z"),
    row("ask", "idle", "2026-12-29T05:00:00Z", { pendingCount: 2 }),
    row("fail", "failed", "2026-12-29T04:00:00Z"),
    row("stuck", "blocked", "2026-12-29T04:00:00Z"),
  ];
  assert.deepEqual(names(childChats(items, chats)), [
    ["ask", "needs_you"],
    ["fail", "failed"],
    ["stuck", "asking"],
    ["run", "running"],
    ["newer", "unread"],
    ["new", "unread"],
    ["quiet", "idle"],
  ]);
});

test("a child outside the chat list keeps what its work row knows", () => {
  const children = childChats(
    [
      work("away", "running"),
      work("away", "running"),
      work("native", "running", { source: "claude", native: {} }),
      work("nightly", "running", { kind: "schedule" }),
    ],
    [],
  );
  assert.deepEqual(names(children), [["away", "running"]]);
  assert.equal(children[0].title, "away work");
});

test("older quiet children fold, unless a row is asked for", () => {
  const children = childChats(
    ["a", "b", "c", "d", "e", "f"].map((id) => work(id)),
    ["a", "b", "c", "d", "e", "f"].map((id, index) =>
      row(id, "idle", `2026-12-29T0${9 - index}:00:00Z`),
    ),
  );
  const { shown, folded } = childChatGroups(children, new Set(["work_f"]));
  assert.deepEqual(
    names(shown).map(([id]) => id),
    ["a", "b", "c", "d", "f"],
  );
  assert.deepEqual(
    names(folded).map(([id]) => id),
    ["e"],
  );
});
