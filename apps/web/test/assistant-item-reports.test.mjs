// PA-36: reports reach the person where they asked; an item's conversation
// folds its fact turns and marks the reports its person turns made, from
// structured fields only.
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const {
  foldFactTurns,
  homeReportViews,
  isFactInput,
  itemReportsOf,
  afterTurnAt,
  spokenTurns,
} = await import("../src/features/personal-agent/item-reports.ts");
const { placeByTime } =
  await import("../src/features/personal-agent/assistant-model.ts");

const notice = (noticeKind) => ({ kind: "foundry_notice", noticeKind });
const person = (id, inputSource, extra = {}) => ({
  id,
  role: "person",
  ...(inputSource ? { inputSource } : {}),
  ...extra,
});
const answer = (id, extra = {}) => ({ id, role: "assistant", ...extra });

test("facts are everything but the person and the notices relaying their words", () => {
  assert.equal(isFactInput(undefined), false);
  assert.equal(isFactInput({ kind: "person" }), false);
  assert.equal(isFactInput({ kind: "session" }), true);
  assert.equal(isFactInput({ kind: "scheduled" }), true);
  assert.equal(isFactInput({ kind: "child_report" }), true);
  assert.equal(isFactInput(notice("idle")), true);
  assert.equal(isFactInput(notice("question_answer")), false);
  assert.equal(isFactInput(notice("decision_note")), false);
});

test("consecutive fact turns fold into one work log; person turns stay", () => {
  const lines = [
    person("s:0", { kind: "session" }),
    answer("s:a0"),
    person("s:1"),
    answer("s:a1"),
    person("s:2", { kind: "child_report" }),
    answer("s:a2"),
    person("s:3", notice("idle")),
    answer("s:a3"),
    person("s:4", notice("question_answer")),
    answer("s:a4"),
    person("s:5", { kind: "child_report" }),
    answer("s:a5", { streaming: true }),
  ];
  assert.deepEqual(
    foldFactTurns(lines).map((unit) =>
      "worklog" in unit ? unit.worklog.map((line) => line.id) : unit.line.id,
    ),
    [
      // The main conversation's brief is a fact too.
      ["s:0", "s:a0"],
      "s:1",
      "s:a1",
      ["s:2", "s:a2", "s:3", "s:a3"],
      // The person's words relayed by a notice, and a turn still written.
      "s:4",
      "s:a4",
      "s:5",
      "s:a5",
    ],
  );
  assert.deepEqual([...spokenTurns(lines, true)], ["s:1", "s:4"]);
  // The home folds nothing: every turn's reply is shown there.
  assert.deepEqual(
    [...spokenTurns(lines, false)],
    ["s:0", "s:1", "s:2", "s:3", "s:4", "s:5"],
  );
});

test("an item's report events become its reports and name their turns", () => {
  const reports = itemReportsOf({ id: "pai_1", text: "Budget review" }, [
    { id: "pie_0", kind: "created", at: "2026-12-21T09:00:00Z" },
    {
      id: "pie_1",
      kind: "report",
      at: "2026-12-21T10:00:00Z",
      detail: {
        note: "The draft is ready.",
        refs: [{ kind: "url", ref: "https://example.invalid/d" }],
        sessionId: "sess_1",
        inputId: "in_1",
        deliveredTo: "home",
      },
    },
  ]);
  assert.deepEqual(reports, [
    {
      id: "pie_1",
      itemId: "pai_1",
      itemTitle: "Budget review",
      at: "2026-12-21T10:00:00Z",
      note: "The draft is ready.",
      refs: [{ kind: "url", ref: "https://example.invalid/d" }],
      deliveredTo: "home",
      turn: "sess_1:in_1",
    },
  ]);
  assert.deepEqual(
    homeReportViews([
      {
        id: "pie_1",
        itemId: "pai_1",
        itemTitle: "Budget review",
        at: "2026-12-21T10:00:00Z",
        note: "n",
        replies: [{ inboxId: "pin_1", at: "2026-12-21T10:05:00Z" }],
      },
    ])[0].replies,
    [{ inboxId: "pin_1", at: "2026-12-21T10:05:00Z" }],
  );
});

test("a marker sits under the turn that made its report", () => {
  const lines = [
    person("h:1", undefined, { at: "2026-12-22T06:44:00Z" }),
    answer("h:a1", { at: "2026-12-22T06:44:10Z" }),
    person("h:2", undefined, { at: "2026-12-22T06:50:00Z" }),
    answer("h:a2", { at: "2026-12-22T06:50:05Z" }),
  ];
  assert.equal(afterTurnAt(lines, "h:1"), "2026-12-22T06:49:59.999Z");
  assert.equal(afterTurnAt(lines, "h:2"), "9999-12-31T23:59:59.999Z");
  assert.equal(afterTurnAt(lines, "h:9"), "");
  // Made mid-turn, before its reply was written: still placed after it.
  const placed = placeByTime(
    lines,
    [{ at: "2026-12-22T06:44:05Z", turn: "h:1" }],
    (entry) => afterTurnAt(lines, entry.turn) || entry.at,
  );
  assert.deepEqual(
    placed.map((unit) => ("entry" in unit ? "report" : unit.line.id)),
    ["h:1", "h:a1", "report", "h:2", "h:a2"],
  );
  assert.equal(
    homeReportViews([
      {
        id: "pie_2",
        itemId: "pai_2",
        itemTitle: "t",
        at: "2026-12-22T06:44:05Z",
        note: "n",
        sessionId: "sess_h",
        inputId: "in_h",
      },
    ])[0].turn,
    "sess_h:in_h",
  );
});

test("reports take their place among the messages by time", () => {
  const lines = [
    { id: "a", at: "2026-12-21T09:00:00Z" },
    { id: "b", at: "2026-12-21T11:00:00Z" },
  ];
  const placed = placeByTime(
    lines,
    [{ at: "2026-12-21T12:00:00Z" }, { at: "2026-12-21T10:00:00Z" }],
    (entry) => entry.at,
  );
  assert.deepEqual(
    placed.map((unit) => ("line" in unit ? unit.line.id : unit.entry.at)),
    ["a", "2026-12-21T10:00:00Z", "b", "2026-12-21T12:00:00Z"],
  );
});

test("Foundry's own reports say so and what they are (PA-37)", () => {
  const [reminder] = itemReportsOf({ id: "pai_1", text: "Call the plumber" }, [
    {
      id: "pie_r",
      kind: "report",
      actor: "foundry",
      at: "2026-12-22T09:00:00Z",
      detail: { note: "Reminder due", notice: "reminder", deliveredTo: "home" },
    },
  ]);
  assert.equal(reminder.author, "foundry");
  assert.equal(reminder.notice, "reminder");
  const [itemOwn] = itemReportsOf({ id: "pai_1", text: "t" }, [
    {
      id: "pie_i",
      kind: "report",
      actor: "assistant",
      at: "2026-12-22T09:00:00Z",
      detail: { note: "Done." },
    },
  ]);
  assert.equal(itemOwn.author, undefined);
  const [digest] = homeReportViews([
    {
      id: "pie_d",
      itemId: "",
      itemTitle: "",
      at: "2026-12-22T09:00:00Z",
      note: "Open: 2",
      author: "foundry",
      notice: "digest",
    },
  ]);
  assert.deepEqual(
    { author: digest.author, notice: digest.notice, itemId: digest.itemId },
    { author: "foundry", notice: "digest", itemId: "" },
  );
});
