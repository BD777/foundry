// The assistant home shows every answer a turn gave, not only its last
// (dev, 2026-11-28, assistant home turn 63f90d19, text shortened): the
// assistant answered, handed work off with a tool call, and answered again.
// Each answer is its own response stream (`_response_stream`,
// `_response_stream_2`); the home kept only the second, so the first
// vanished from the page once the second arrived.
import assert from "node:assert/strict";
import test from "node:test";

const model = await import("../src/features/personal-agent/assistant-model.ts");

const sessionId = "sess_pa_home";
const inputId = "63f90d19-2155-5728-8c2f-e9cffa30ed6a";
const stream = (ordinal) =>
  `evt_${sessionId}_${inputId}_response_stream${ordinal > 1 ? `_${ordinal}` : ""}`;

function session(events) {
  return {
    id: sessionId,
    workspaceId: "ws_pa",
    status: "completed",
    source: "chat",
    startedAt: "2026-11-28T04:52:10.000Z",
    completedAt: "2026-11-28T04:54:58.679Z",
    input: { id: inputId, prompt: "How is each source extracted?" },
    events: [
      {
        id: `evt_${inputId}`,
        sessionId,
        at: "2026-11-28T04:52:10.330Z",
        label: "User message",
        detail: "",
        level: "info",
        message: {
          id: inputId,
          kind: "user",
          text: "How is each source extracted?",
          at: "2026-11-28T04:52:10.330Z",
        },
      },
      ...events,
    ],
  };
}

const firstAnswer = {
  id: stream(1),
  sessionId,
  at: "2026-11-28T04:54:38.449Z",
  label: "Response stream",
  detail: "Here is how each source is extracted: …",
  level: "info",
};
const handoff = {
  id: "evt_tool_send",
  sessionId,
  at: "2026-11-28T04:54:54.666Z",
  label: "Used tool",
  detail: "",
  level: "info",
  message: {
    id: `${inputId}/toolu_send`,
    kind: "tool",
    callId: "toolu_send",
    status: "completed",
    title: "Used tool",
    text: "mcp__foundry__send_message",
  },
};
const secondAnswer = {
  id: stream(2),
  sessionId,
  at: "2026-11-28T04:54:58.624Z",
  label: "Response stream",
  detail: "I handed the review to the reconciliation project.",
  level: "info",
};

test("an answer before a step stays when the turn answers again", () => {
  const lines = model.assistantLines([
    session([firstAnswer, handoff, secondAnswer]),
  ]);
  assert.deepEqual(
    lines.map((line) => [line.role, line.text]),
    [
      ["person", "How is each source extracted?"],
      ["assistant", firstAnswer.detail],
      ["assistant", secondAnswer.detail],
    ],
  );
});

test("a repeat of the answer past bookkeeping is the same answer", () => {
  // Turn 5fe3bcf6: a timer snapshot closed the stream, and the full
  // message repeated the streamed text as `_response_stream_2`. Nothing
  // the page shows came between them: one answer, as the chat shows it.
  const timers = {
    id: "evt_timers",
    sessionId,
    at: "2026-11-28T04:43:58.214Z",
    label: "Scheduled tasks updated",
    detail: "",
    level: "info",
    metadata: { timerSnapshot: { timers: [] } },
  };
  const lines = model.assistantLines([
    session([
      firstAnswer,
      timers,
      { ...secondAnswer, detail: firstAnswer.detail },
    ]),
  ]);
  assert.deepEqual(
    lines.map((line) => [line.role, line.text]),
    [
      ["person", "How is each source extracted?"],
      ["assistant", firstAnswer.detail],
    ],
  );
});

test("the turn's handoff stays under its last answer", () => {
  const create = {
    ...handoff,
    message: {
      ...handoff.message,
      text: `mcp__foundry__create_session\n\n\`\`\`json\n${JSON.stringify(
        { title: "Review", workspaceId: "ws_alpha", prompt: "Go." },
        null,
        2,
      )}\n\`\`\``,
    },
  };
  const both = model.assistantLines([
    session([firstAnswer, create, secondAnswer]),
  ]);
  assert.equal(both[1].handoffs, undefined);
  assert.equal(both[2].handoffs?.length, 1);
  // A turn that ends on the handoff keeps it under the answer before it.
  const ending = model.assistantLines([session([firstAnswer, create])]);
  assert.equal(ending.length, 2);
  assert.equal(ending[1].handoffs?.length, 1);
});
