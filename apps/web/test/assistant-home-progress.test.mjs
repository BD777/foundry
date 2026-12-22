// PA-40: the Assistant home shows the work it follows, what runs and where,
// folds its helpers' reports, asks items' questions where the person asked
// for the item, and promises news only where reports come — from
// structured facts only.
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const {
  followingCount,
  helpersByMessage,
  homeHelperTasks,
  itemRunning,
  reportsReachHome,
} = await import("../src/features/personal-agent/home-progress.ts");
const { foldFactTurns, isHelperReportInput } =
  await import("../src/features/personal-agent/item-reports.ts");
const { homeQuestions, homeQuestionMessageId, startedOnHome } =
  await import("../src/lib/home-questions.ts");

const home = new Set(["sess_home", "sess_home_2"]);
const task = (id, extra = {}) => ({
  id,
  conversationSessionId: "sess_home",
  sessionId: `sess_${id}`,
  workspaceId: "ws_project",
  title: `Helper ${id}`,
  status: "running",
  readOnly: false,
  createdAt: "2026-12-22T08:00:00Z",
  updatedAt: "2026-12-22T08:00:00Z",
  ...extra,
});
const item = (id, extra = {}) => ({
  id,
  status: "open",
  owner: "assistant",
  helpers: [],
  ...extra,
});
const running = (extra = {}) => ({
  tier: "running",
  reason: "helper_running",
  ...extra,
});

test("the home follows its running items once and its own running helpers", () => {
  const items = [
    item("pai_run", { activity: running() }),
    // Read twice (started from a message, and open): counted once.
    item("pai_run", { activity: running() }),
    item("pai_quiet", { activity: { tier: "quiet", reason: "not_started" } }),
    item("pai_you", { activity: { tier: "you", reason: "request" } }),
    item("pai_person", { owner: "person", activity: running() }),
    item("pai_done", { status: "done", activity: running() }),
    item("pai_archived", { archivedAt: "x", activity: running() }),
  ];
  const tasks = [
    task("free"),
    task("queued", { status: "queued" }),
    task("blocked", { status: "blocked" }),
    // On an item: its item's activity counts it.
    task("onItem", { itemId: "pai_run" }),
    task("ended", { status: "done" }),
    task("elsewhere", { conversationSessionId: "sess_item_conv" }),
  ];
  assert.deepEqual(
    homeHelperTasks(tasks, home).map((entry) => entry.id),
    ["free", "queued", "blocked"],
  );
  assert.equal(followingCount({ items, tasks, homeSessionIds: home }), 4);
  assert.equal(
    followingCount({ items: [], tasks: [], homeSessionIds: home }),
    0,
  );
});

test("what runs on an item: its helper's title, else the tasks', else its holder", () => {
  const helpers = [
    {
      sessionId: "sess_h1",
      title: "Draft the migration guide",
      status: "running",
      readOnly: false,
    },
  ];
  assert.deepEqual(
    itemRunning(
      item("a", {
        helpers,
        activity: running({ sessionId: "sess_h1", since: "2026-12-22T08:01Z" }),
      }),
    ),
    {
      kind: "helper",
      title: "Draft the migration guide",
      sessionId: "sess_h1",
      since: "2026-12-22T08:01Z",
    },
  );
  assert.equal(
    itemRunning(item("b", { activity: running({ sessionId: "sess_t" }) }), [
      { sessionId: "sess_t", title: "Read the logs" },
    ]).title,
    "Read the logs",
  );
  assert.deepEqual(
    itemRunning(
      item("c", {
        holderSessionId: "sess_holder",
        activity: running({
          reason: "holder_running",
          sessionId: "sess_holder",
        }),
      }),
    ),
    { kind: "holder", sessionId: "sess_holder" },
  );
  assert.equal(
    itemRunning(item("d", { activity: running({ reason: "dispatching" }) }))
      .kind,
    "dispatching",
  );
  assert.equal(
    itemRunning(
      item("e", { activity: running({ reason: "assistant_answering" }) }),
    ).kind,
    "answering",
  );
  assert.equal(
    itemRunning(item("f", { activity: { tier: "quiet", reason: "paused" } })),
    undefined,
  );
  assert.equal(
    itemRunning(item("g", { status: "done", activity: running() })),
    undefined,
  );
});

test("a home helper runs under the person's message it came from", () => {
  const lines = [
    { id: "sess_home:in1", role: "person", at: "2026-12-22T07:00:00Z" },
    { id: "sess_home:a1", role: "assistant", at: "2026-12-22T07:00:05Z" },
    {
      id: "sess_home:rep",
      role: "person",
      at: "2026-12-22T07:30:00Z",
      inputSource: { kind: "child_report", sessionId: "sess_x" },
    },
    { id: "sess_home:in2", role: "person", at: "2026-12-22T07:50:00Z" },
    { id: "sess_home:in3", role: "person", at: "2026-12-22T09:00:00Z" },
    { id: "sess_home_2:in4", role: "person", at: "2026-12-22T07:55:00Z" },
  ];
  const placed = helpersByMessage(
    [
      // After in2 and the report, before in3: under in2, never the report.
      task("t1", { createdAt: "2026-12-22T08:00:00Z" }),
      task("t2", { createdAt: "2026-12-22T07:00:30Z" }),
      // Its session's message, not the later one in another session.
      task("t3", {
        conversationSessionId: "sess_home_2",
        createdAt: "2026-12-22T08:00:00Z",
      }),
      // Nothing the person wrote before it: not placed.
      task("t4", { createdAt: "2026-12-22T06:00:00Z" }),
    ],
    lines,
  );
  assert.deepEqual(
    Object.fromEntries(
      [...placed].map(([id, tasks]) => [id, tasks.map((entry) => entry.id)]),
    ),
    {
      "sess_home:in2": ["t1"],
      "sess_home:in1": ["t2"],
      "sess_home_2:in4": ["t3"],
    },
  );
});

test("the home folds only its helpers' reports, keeping its reply", () => {
  const lines = [
    { id: "h:1", role: "person" },
    { id: "h:a1", role: "assistant" },
    {
      id: "h:2",
      role: "person",
      inputSource: { kind: "child_report", sessionId: "sess_c" },
    },
    { id: "h:a2", role: "assistant" },
    {
      id: "h:3",
      role: "person",
      inputSource: { kind: "session", sessionId: "sess_s" },
    },
    { id: "h:a3", role: "assistant", streaming: true },
    // A notice and a schedule are facts, but not a helper's: they stay.
    {
      id: "h:4",
      role: "person",
      inputSource: { kind: "foundry_notice", noticeKind: "digest" },
    },
    { id: "h:a4", role: "assistant" },
    // A report with no session named, or that starts a new part: stays.
    { id: "h:5", role: "person", inputSource: { kind: "child_report" } },
    {
      id: "h:6",
      role: "person",
      startsConversation: "sess_next",
      inputSource: { kind: "child_report", sessionId: "sess_d" },
    },
  ];
  assert.deepEqual(
    foldFactTurns(lines, "helperReports").map((unit) =>
      "worklog" in unit ? unit.worklog.map((line) => line.id) : unit.line.id,
    ),
    [
      "h:1",
      "h:a1",
      ["h:2"],
      "h:a2",
      ["h:3"],
      "h:a3",
      "h:4",
      "h:a4",
      "h:5",
      "h:6",
    ],
  );
  assert.equal(isHelperReportInput({ kind: "child_report" }), false);
  assert.equal(isHelperReportInput({ kind: "scheduled" }), false);
  assert.equal(
    isHelperReportInput({ kind: "session", sessionId: "sess_s" }),
    true,
  );
});

test("an item's questions show on the home that started it", () => {
  assert.equal(
    startedOnHome({
      sourceSessionId: "sess_home",
      sourceInputId: "in1",
      origin: { kind: "web", sessionId: "sess_home" },
    }),
    true,
  );
  // Older items name no origin: their source turn says enough.
  assert.equal(
    startedOnHome({ sourceSessionId: "sess_home", sourceInputId: "in1" }),
    true,
  );
  assert.equal(startedOnHome({ origin: { kind: "web" } }), false);
  assert.equal(
    startedOnHome({
      sourceSessionId: "s",
      sourceInputId: "i",
      origin: { kind: "channel" },
    }),
    false,
  );
  assert.equal(
    startedOnHome({
      sourceSessionId: "s",
      sourceInputId: "i",
      origin: { kind: "web", fromItemId: "pai_parent" },
    }),
    false,
  );
  const entry = (id, extra = {}) => ({
    id,
    itemId: "pai_home",
    state: "open",
    source: "question",
    ...extra,
  });
  assert.deepEqual(
    homeQuestions(
      [
        entry("q"),
        entry("approval", { source: "needs_hands" }),
        entry("write", { source: "connector_write" }),
        entry("wait", { source: "item_wait" }),
        entry("asks", { source: "assistant_question" }),
        entry("other", { itemId: "pai_elsewhere" }),
        entry("none", { itemId: undefined }),
        entry("answered", { state: "replied" }),
        entry("done", { source: "item_done" }),
        entry("attention", { source: "item_attention" }),
        entry("digest", { source: "digest" }),
        entry("failed", { source: "turn_failed" }),
      ],
      new Set(["pai_home"]),
    ).map((question) => question.id),
    ["q", "approval", "write", "wait", "asks"],
  );
  assert.equal(homeQuestionMessageId("pnd_1"), "pending:pnd_1");
});

test("the card promises news only where its reports come", () => {
  const lines = [
    { id: "sess_home:in1", role: "person" },
    {
      id: "sess_home:rep",
      role: "person",
      inputSource: { kind: "child_report", sessionId: "sess_c" },
    },
    { id: "sess_home:feishu", role: "person" },
  ];
  const inbox = [
    { inputId: "in1", channel: "web" },
    { inputId: "feishu", channel: "feishu" },
  ];
  const from = (input, extra = {}) =>
    item("pai", {
      sourceSessionId: "sess_home",
      sourceInputId: input,
      origin: { kind: "web", sessionId: "sess_home" },
      ...extra,
    });
  assert.equal(reportsReachHome(from("in1"), lines, inbox), true);
  // A message the inbox has not listed (older): the home message decides.
  assert.equal(reportsReachHome(from("in1"), lines, []), true);
  // Asked in Feishu: its reports go there.
  assert.equal(reportsReachHome(from("feishu"), lines, inbox), false);
  // Added in a turn a helper's report started: no message of the person's.
  assert.equal(reportsReachHome(from("rep"), lines, inbox), false);
  // Not shown here, closed, or the person's own: no promise.
  assert.equal(reportsReachHome(from("gone"), lines, inbox), false);
  assert.equal(
    reportsReachHome(from("in1", { status: "done" }), lines, inbox),
    false,
  );
  assert.equal(
    reportsReachHome(from("in1", { owner: "person" }), lines, inbox),
    false,
  );
  assert.equal(
    reportsReachHome(
      from("in1", { origin: { kind: "web", fromItemId: "pai_x" } }),
      lines,
      inbox,
    ),
    false,
  );
});
