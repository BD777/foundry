// Day, week and range boundaries are the browser's: pin a zone eight hours
// from UTC so "today" differs from the UTC day.
process.env.TZ = "Asia/Shanghai";

import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);
const model = await import("../src/features/personal-agent/items-model.ts");

// Thursday 2026-10-15 09:00 in Shanghai.
const now = new Date("2026-10-15T01:00:00Z");

function item(id, fields = {}) {
  return {
    id,
    intentRevision: 1,
    revision: 1,
    owner: "person",
    text: `item ${id}`,
    remind: false,
    status: "open",
    createdAt: "2026-10-10T01:00:00Z",
    updatedAt: "2026-10-10T01:00:00Z",
    helpers: [],
    ...fields,
  };
}

function helper(status, fields = {}) {
  return {
    sessionId: `sess_${status}`,
    status,
    readOnly: false,
    ...fields,
  };
}

test("the day and the week start at local midnight, the week on Monday", () => {
  assert.equal(
    model.startOfLocalDay(now).toISOString(),
    "2026-10-14T16:00:00.000Z",
  );
  assert.equal(
    model.startOfLocalWeek(now).toISOString(),
    "2026-10-11T16:00:00.000Z",
  );
  // Sunday 2026-10-18 belongs to the week that began on Monday the 12th.
  assert.equal(
    model.startOfLocalWeek(new Date("2026-10-18T06:00:00Z")).toISOString(),
    "2026-10-11T16:00:00.000Z",
  );
});

test("ranges are half-open windows in local time; all has no bounds", () => {
  assert.deepEqual(model.rangeFor("today", now), {
    from: "2026-10-14T16:00:00.000Z",
    to: "2026-10-15T16:00:00.000Z",
  });
  assert.deepEqual(model.rangeFor("week", now), {
    from: "2026-10-11T16:00:00.000Z",
    to: "2026-10-18T16:00:00.000Z",
  });
  assert.deepEqual(model.rangeFor("lastWeek", now), {
    from: "2026-10-04T16:00:00.000Z",
    to: "2026-10-11T16:00:00.000Z",
  });
  assert.deepEqual(model.rangeFor("month", now), {
    from: "2026-09-30T16:00:00.000Z",
    to: "2026-10-31T16:00:00.000Z",
  });
  assert.deepEqual(model.rangeFor("all", now), {});
});

test("a custom range includes both calendar days and ignores an unreadable side", () => {
  assert.deepEqual(model.customRange("2026-10-01", "2026-10-03"), {
    from: "2026-09-30T16:00:00.000Z",
    to: "2026-10-03T16:00:00.000Z",
  });
  assert.deepEqual(model.customRange("", "2026-10-03"), {
    to: "2026-10-03T16:00:00.000Z",
  });
  assert.deepEqual(model.customRange("10/01/2026", ""), {});
});

test("item marks use closed status, owner, requests, running, then queued", () => {
  const running = helper("running");
  const queued = helper("queued");
  const asking = helper("asking");
  const needsYou = [{ id: "pnd_1" }, { id: "pnd_2" }];
  const cases = [
    [
      "person",
      { owner: "person", needsYou, helpers: [running] },
      { kind: "person" },
    ],
    [
      "requests",
      { needsYou, helpers: [running] },
      { kind: "assistant", state: "asking", count: 2, helper: undefined },
    ],
    [
      "overlapping request and helper",
      { needsYou, helpers: [asking] },
      { kind: "assistant", state: "asking", count: 2, helper: asking },
    ],
    [
      "helper question",
      { helpers: [queued, running, asking] },
      { kind: "assistant", state: "asking", count: 1, helper: asking },
    ],
    [
      "running ahead of queued",
      { helpers: [queued, running] },
      { kind: "assistant", state: "running", helper: running },
    ],
    [
      "queued",
      { helpers: [queued] },
      { kind: "assistant", state: "queued", helper: queued },
    ],
    [
      "idle",
      { helpers: [helper("done"), helper("failed")] },
      { kind: "assistant", state: "idle" },
    ],
    [
      "done",
      { status: "done", needsYou, helpers: [running] },
      { kind: "closed", state: "done" },
    ],
    [
      "dropped",
      { owner: "person", status: "dropped" },
      { kind: "closed", state: "dropped" },
    ],
  ];
  for (const [label, fields, expected] of cases) {
    assert.deepEqual(
      model.itemMark(item(label, { owner: "assistant", ...fields })),
      expected,
      label,
    );
  }
});

test("closed today is what the card folds: done or dropped since local midnight", () => {
  const items = [
    item("open", { closedAt: undefined }),
    item("done-today", {
      status: "done",
      closedAt: "2026-10-14T20:00:00Z",
    }),
    item("dropped-yesterday", {
      status: "dropped",
      closedAt: "2026-10-13T20:00:00Z",
    }),
    item("done-before-midnight", {
      status: "done",
      closedAt: "2026-10-14T15:59:59Z",
    }),
  ];
  assert.deepEqual(
    model.closedToday(items, now).map((entry) => entry.id),
    ["done-today"],
  );
});

test("items group by the local day of their last update, newest day first", () => {
  const items = [
    item("today", { updatedAt: "2026-10-15T00:30:00Z" }),
    item("today-later", { updatedAt: "2026-10-14T20:00:00Z" }),
    item("yesterday", { updatedAt: "2026-10-14T10:00:00Z" }),
    item("earlier", { updatedAt: "2026-10-01T10:00:00Z" }),
  ];
  const groups = model.groupByDay(items, now);
  assert.deepEqual(
    groups.map((group) => group.relation),
    ["today", "yesterday", "earlier"],
  );
  assert.deepEqual(
    groups[0].items.map((entry) => entry.id),
    ["today", "today-later"],
  );
});

test("the summary headline is its first line without Markdown marks", () => {
  assert.equal(model.summaryHeadline(undefined), "");
  assert.equal(model.summaryHeadline("\n## 结果\n- 已部署 dev\n"), "结果");
  assert.equal(model.summaryHeadline("  - 第一条\n第二条"), "第一条");
});

test("linked session ids gather every item helper, so the card can hide them", () => {
  const ids = model.linkedSessionIds([
    item("a", { helpers: [helper("running", { sessionId: "sess_a" })] }),
    item("b", { helpers: [helper("done", { sessionId: "sess_b" })] }),
  ]);
  assert.deepEqual([...ids].sort(), ["sess_a", "sess_b"]);
});

test("the review is Markdown built from counts and the items under each report group", () => {
  const labels = {
    title: "Items review",
    range: "2026-10-11 – 2026-10-17",
    summary: "1 done · 1 moved forward",
    groups: {
      done: "Done",
      new: "New",
      movedForward: "Moved forward",
      dropped: "Not doing",
    },
    owners: { person: "You", assistant: "Assistant" },
    updated: "Updated",
    closed: "Finished",
    empty: "No items in this range.",
  };
  const markdown = model.reportMarkdown(
    {
      from: "2026-10-11T16:00:00.000Z",
      to: "2026-10-18T16:00:00.000Z",
      counts: { done: 1, new: 0, movedForward: 1, dropped: 0 },
      groups: [
        {
          kind: "movedForward",
          items: [
            item("open", {
              owner: "assistant",
              summary: "## Progress\n- waiting for CI",
              updatedAt: "2026-10-14T01:00:00Z",
            }),
          ],
        },
        {
          kind: "done",
          items: [
            item("done", {
              status: "done",
              text: "deploy llm-gateway",
              updatedAt: "2026-10-13T01:00:00Z",
              closedAt: "2026-10-13T01:00:00Z",
            }),
          ],
        },
        { kind: "dropped", items: [] },
      ],
    },
    labels,
  );
  assert.match(markdown, /^# Items review\n/);
  assert.match(markdown, /1 done · 1 moved forward/);
  assert.doesNotMatch(markdown, /## (New|Not doing)/);
  assert.match(markdown, /## Moved forward \(1\)/);
  assert.match(
    markdown,
    /- \*\*item open\*\* \(Assistant; Updated 2026-10-14\)/,
  );
  assert.match(
    markdown,
    /- \*\*deploy llm-gateway\*\* \(You; Updated 2026-10-13; Finished 2026-10-13\)/,
  );
  assert.match(markdown, /\n {2}Progress\n/);
  assert.match(markdown, /- \*\*deploy llm-gateway\*\* \(You;/);
  assert.doesNotMatch(markdown, /## Not doing it/);
});

function operation(status, fields = {}) {
  return {
    id: `paop_${status}`,
    itemId: "a",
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

test("an item's run state comes from its helpers, then its unsent step, never the plan alone", () => {
  const working = item("a", {
    owner: "assistant",
    plan: { mode: "execute", progress: "working" },
  });
  assert.equal(model.itemRunState(working, []), "notRunning");
  assert.equal(
    model.itemRunState(working, [operation("review", { sessionId: "s" })]),
    "notRunning",
  );
  assert.equal(
    model.itemRunState(working, [operation("pending")]),
    "dispatching",
  );
  assert.equal(
    model.itemRunState(working, [operation("dispatching")]),
    "dispatching",
  );
  assert.equal(
    model.itemRunState(working, [
      operation("waiting", {
        reason: "existing_owner_conflict",
        conflictSessionId: "sess_old",
      }),
    ]),
    "stalled",
  );
  assert.equal(
    model.itemRunState(working, [
      operation("failed", { reason: "existing_owner_busy" }),
    ]),
    "dispatchFailed",
  );
  // A step a session took is that session's to report.
  assert.equal(
    model.itemRunState(working, [
      operation("failed", { reason: "execution_failed", sessionId: "s" }),
    ]),
    "notRunning",
  );
  // Another item's step is not this one's.
  assert.equal(
    model.itemRunState(working, [operation("waiting", { itemId: "b" })]),
    "notRunning",
  );
  const helped = { ...working, helpers: [helper("running")] };
  assert.equal(model.itemRunState(helped, [operation("waiting")]), "running");
  assert.equal(
    model.itemRunState({ ...working, helpers: [helper("queued")] }, []),
    "queued",
  );
});

test("the item's dispatch row shows its latest unsent step only while the item is open", () => {
  const open = item("a", { owner: "assistant" });
  const older = operation("failed", {
    id: "paop_old",
    createdAt: "2026-12-15T06:25:28Z",
  });
  const latest = operation("waiting", { id: "paop_new" });
  assert.equal(model.itemDispatch(open, [older, latest])?.id, "paop_new");
  assert.equal(model.itemDispatch(open, [older])?.id, "paop_old");
  assert.equal(
    model.itemDispatch(open, [older, operation("cancelled")]),
    undefined,
  );
  assert.equal(
    model.itemDispatch({ ...open, status: "done" }, [latest]),
    undefined,
  );
});

test("operation reasons map to their texts and keep unknown codes", () => {
  assert.equal(
    model.operationReasonKey("existing_owner_conflict"),
    "existing_owner_conflict",
  );
  assert.equal(
    model.operationReasonKey("dependency_pending: pai_1"),
    "dependency_pending",
  );
  assert.equal(
    model.operationReasonKey("cancelled_before_dispatch"),
    "cancelled_before_dispatch",
  );
  assert.equal(model.operationReasonKey("quota_exhausted"), undefined);
  assert.equal(model.operationReasonKey(undefined), undefined);
  assert.equal(
    model.operationWaitMinutes(
      { waitingSince: "2026-12-15T07:02:47Z" },
      new Date("2026-12-15T07:12:59Z"),
    ),
    10,
  );
  assert.equal(model.operationWaitMinutes({}), undefined);
});
