// DEV-422 B2: the one mapping from an item's server-derived activity to what
// the Web shows. Every reason has a mark, a tone, a group and words in both
// languages; nothing is derived from helpers, operations or needsYou.
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);
const activity =
  await import("../src/features/personal-agent/item-activity.ts");
const { personalAgent: en } =
  await import("../src/i18n/locales/en/personalAgent.ts");
const { personalAgent: zh } =
  await import("../src/i18n/locales/zh-CN/personalAgent.ts");

const lookup = (catalog, key) =>
  key.split(".").reduce((value, part) => value?.[part], catalog);

function item(fields = {}) {
  return {
    id: "pai_1",
    owner: "assistant",
    status: "open",
    helpers: [],
    ...fields,
  };
}

// The table the person approved (DEV-422 §2 Web), reason by reason.
const expected = {
  request: ["you", "question", "warn", "Waiting for you", "等你处理"],
  unread_answer: ["you", "reply", "warn", "Replied", "已回复"],
  holder_failed: ["attention", "failed", "error", "Run failed", "运行失败"],
  helper_failed: ["attention", "failed", "error", "Helper failed", "帮手失败"],
  helper_stuck: ["attention", "warning", "warn", "Helper stuck", "帮手卡住了"],
  dispatch_failed: [
    "attention",
    "failed",
    "error",
    "Step didn't start",
    "步骤没能启动",
  ],
  dispatch_cancelled: [
    "attention",
    "warning",
    "warn",
    "Step cancelled",
    "步骤被取消",
  ],
  device_offline: [
    "attention",
    "offline",
    "warn",
    "Computer offline",
    "电脑离线",
  ],
  claimed_working_idle: ["attention", "warning", "warn", "Stalled", "停滞"],
  holder_running: ["running", "running", "neutral", "Working", "正在处理"],
  helper_running: [
    "running",
    "running",
    "neutral",
    "Helper working",
    "帮手在做",
  ],
  dispatching: ["running", "running", "neutral", "Sending a step", "正在派发"],
  assistant_answering: [
    "running",
    "running",
    "neutral",
    "Assistant answering",
    "助理在回复",
  ],
  waiting_external: [
    "quiet",
    "waiting",
    "muted",
    "Waiting on others",
    "等外部",
  ],
  not_started: ["quiet", "notStarted", "muted", "Not started", "未开始"],
  in_review: ["quiet", "review", "muted", "In review", "复核中"],
  paused: ["quiet", "paused", "muted", "Paused", "暂停中"],
  person_owned: ["quiet", "todo", "muted", "Your to-do", "你的待办"],
  closed: ["quiet", "done", "green", "Done", "已完成"],
};

test("every server reason maps to its mark, tone, group and words in both languages", () => {
  assert.deepEqual(
    Object.keys(activity.activityReasons).sort(),
    Object.keys(expected).sort(),
    "the Web knows exactly the reasons item.DeriveActivity gives",
  );
  for (const [reason, [tier, mark, tone, enWord, zhWord]] of Object.entries(
    expected,
  )) {
    const view = activity.itemActivity(
      item({
        status: reason === "closed" ? "done" : "open",
        activity: { tier, reason, sessionId: "sess_x", since: "t" },
      }),
    );
    assert.equal(view.tier, tier, reason);
    assert.equal(view.reason, reason, reason);
    assert.equal(view.mark, mark, reason);
    assert.equal(view.tone, tone, reason);
    assert.equal(
      view.group,
      tier === "you" || tier === "attention" ? "needsYou" : "byDate",
      reason,
    );
    assert.equal(lookup(en, view.labelKey), enWord, `${reason} en`);
    assert.equal(lookup(zh, view.labelKey), zhWord, `${reason} zh`);
    if (tier === "attention" || tier === "you") {
      assert.ok(view.explainKey, `${reason} explains itself`);
      assert.equal(typeof lookup(en, view.explainKey), "string", reason);
      assert.equal(typeof lookup(zh, view.explainKey), "string", reason);
    } else {
      assert.equal(view.explainKey, undefined, reason);
    }
    assert.equal(view.sessionId, "sess_x");
  }
});

test("a dropped item shows a dash; an unknown reason falls back to its tier", () => {
  const dropped = activity.itemActivity(
    item({ status: "dropped", activity: { tier: "quiet", reason: "closed" } }),
  );
  assert.equal(dropped.mark, "dropped");
  assert.equal(lookup(en, dropped.labelKey), "Not doing it");

  const unknown = activity.itemActivity(
    item({ activity: { tier: "attention", reason: "brand_new_reason" } }),
  );
  assert.equal(unknown.reason, undefined);
  assert.equal(unknown.group, "needsYou");
  assert.equal(lookup(en, unknown.labelKey), "Needs a look");
  assert.equal(lookup(zh, unknown.labelKey), "需要排查");
});

test("without an activity nothing is guessed from helpers or requests", () => {
  const view = activity.itemActivity(
    item({
      helpers: [{ sessionId: "s", status: "running", readOnly: false }],
      needsYou: [{ id: "p", source: "question", title: "?", createdAt: "t" }],
    }),
  );
  assert.equal(view.tier, "quiet");
  assert.equal(view.group, "byDate");
  assert.equal(lookup(en, view.labelKey), "Open");
  assert.equal(
    activity.itemActivity(item({ owner: "person" })).reason,
    "person_owned",
  );
  assert.equal(
    activity.itemActivity(item({ status: "done" })).reason,
    "closed",
  );
});

test("the list pins its turn first, then what needs a look, in the server's order", () => {
  const rows = [
    item({
      id: "run",
      activity: { tier: "running", reason: "holder_running" },
    }),
    item({
      id: "fail",
      activity: { tier: "attention", reason: "holder_failed" },
    }),
    item({ id: "ask", activity: { tier: "you", reason: "request" } }),
    item({ id: "quiet", activity: { tier: "quiet", reason: "not_started" } }),
    item({
      id: "cancel",
      activity: { tier: "attention", reason: "dispatch_cancelled" },
    }),
    item({ id: "unread", activity: { tier: "you", reason: "unread_answer" } }),
  ];
  const { needsYou, rest } = activity.splitByActivity(rows);
  assert.deepEqual(
    needsYou.map(({ id }) => id),
    ["ask", "unread", "fail", "cancel"],
  );
  assert.deepEqual(
    rest.map(({ id }) => id),
    ["run", "quiet"],
  );
});

test("one status table names helper and session states, blocked included", () => {
  const cases = {
    queued: ["Waiting its turn", "running", true],
    running: ["In progress", "running", true],
    blocked: ["Blocked", "warning", true],
    asking: ["Has a question for you", "question", true],
    done: ["Done", "done", false],
    completed: ["Done", "done", false],
    failed: ["Didn't work out", "failed", false],
    cancelled: ["Stopped", "dropped", false],
    canceled: ["Stopped", "dropped", false],
  };
  for (const [status, [word, mark, active]] of Object.entries(cases)) {
    const view = activity.sessionStatus(status);
    assert.equal(lookup(en, view.labelKey), word, status);
    assert.equal(typeof lookup(zh, view.labelKey), "string", status);
    assert.equal(view.mark, mark, status);
    assert.equal(view.active, active, status);
  }
  assert.equal(activity.sessionStatus("mystery").labelKey, undefined);
});

test("the holder's row: running, idle between turns, or its failed last turn", () => {
  const word = (holder) =>
    lookup(en, activity.holderStatus({ sessionId: "h", ...holder }).labelKey);
  assert.equal(word({ status: "running" }), "In progress");
  assert.equal(word({ status: "queued" }), "Waiting its turn");
  assert.equal(word({ status: "blocked" }), "Blocked");
  assert.equal(word({ status: "completed" }), "Idle");
  assert.equal(
    word({ status: "completed", lastTurnFailed: true }),
    "Last turn failed",
  );
  assert.equal(
    activity.holderStatus({
      sessionId: "h",
      status: "failed",
      lastTurnFailed: true,
    }).kind,
    "failed",
  );
  // Running again after a failure is running.
  assert.equal(
    word({ status: "running", lastTurnFailed: true }),
    "In progress",
  );
});

function operation(status, fields = {}) {
  return {
    id: `paop_${status}`,
    itemId: "pai_1",
    intentRevision: 1,
    stepKey: "revise-guide",
    workspaceId: "ws_a",
    sourceSessionId: "sess_holder",
    inputId: `input_${status}`,
    status,
    revision: 3,
    createdAt: "2026-12-15T07:02:41Z",
    updatedAt: "2026-12-15T07:02:47Z",
    ...fields,
  };
}

test("the dispatch row shows the newest step only when the activity is about it", () => {
  const older = operation("failed", {
    id: "paop_old",
    createdAt: "2026-12-15T06:25:28Z",
  });
  const latest = operation("cancelled", { id: "paop_new" });
  const other = operation("waiting", {
    id: "paop_other",
    itemId: "pai_2",
    createdAt: "2026-12-16T00:00:00Z",
  });
  const withActivity = (reason, tier = "attention", sessionId) =>
    item({ activity: { tier, reason, ...(sessionId ? { sessionId } : {}) } });
  const ops = [older, latest, other];
  assert.equal(
    activity.activityOperation(withActivity("dispatch_cancelled"), ops)?.id,
    "paop_new",
  );
  assert.equal(
    activity.activityOperation(withActivity("dispatching", "running"), ops)?.id,
    "paop_new",
  );
  assert.equal(
    activity.activityOperation(withActivity("device_offline"), ops)?.id,
    "paop_new",
  );
  assert.equal(
    activity.activityOperation(
      withActivity("device_offline", "attention", "s"),
      ops,
    ),
    undefined,
  );
  assert.equal(
    activity.activityOperation(
      withActivity("holder_failed", "attention", "h"),
      ops,
    ),
    undefined,
  );
  assert.equal(activity.latestItemOperation("pai_1", [older])?.id, "paop_old");
});

test("operation reasons map to their texts and keep unknown codes", () => {
  assert.equal(
    activity.operationReasonKey("existing_owner_conflict"),
    "planning.reasons.existing_owner_conflict",
  );
  assert.equal(
    activity.operationReasonKey("dependency_pending: pai_1"),
    "planning.reasons.dependency_pending",
  );
  for (const code of ["intent_changed", "cancelled_before_dispatch"]) {
    const key = activity.operationReasonKey(code);
    assert.equal(typeof lookup(en, key), "string", code);
    assert.equal(typeof lookup(zh, key), "string", code);
  }
  assert.equal(activity.operationReasonKey("quota_exhausted"), undefined);
  assert.equal(activity.operationReasonKey(undefined), undefined);
  assert.equal(
    activity.operationWaitMinutes(
      { waitingSince: "2026-12-15T07:02:47Z" },
      new Date("2026-12-15T07:12:59Z"),
    ),
    10,
  );
  assert.equal(activity.operationWaitMinutes({}), undefined);
});

test("the helper an activity names is its secondary detail", () => {
  const helpers = [
    { sessionId: "a", status: "done", readOnly: false, title: "old" },
    { sessionId: "b", status: "running", readOnly: false, title: "deploy" },
  ];
  assert.equal(
    activity.activityHelper({
      helpers,
      activity: { tier: "running", reason: "helper_running", sessionId: "b" },
    })?.title,
    "deploy",
  );
  assert.equal(
    activity.activityHelper({
      helpers,
      activity: { tier: "running", reason: "holder_running", sessionId: "h" },
    }),
    undefined,
  );
});
