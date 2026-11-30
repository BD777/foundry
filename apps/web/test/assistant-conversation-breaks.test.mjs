import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);
const { assistantLines } =
  await import("../src/features/personal-agent/assistant-model.ts");
const { contextStartOf, breakReasonText } =
  await import("../src/features/personal-agent/conversation-breaks.ts");

// A t that names the key and its values, so the words' choice is visible.
const t = (key, values) =>
  values ? `${key}(${Object.values(values).join(",")})` : key;

function session(id, startedAt, prompt, answer) {
  return {
    id,
    role: "personal_agent",
    source: "chat",
    status: "completed",
    startedAt,
    lastActivityAt: startedAt,
    input: { id: `in_${id}`, prompt },
    events: [
      {
        id: `evt_${id}_in`,
        sessionId: id,
        label: "User message",
        at: startedAt,
        message: { id: `in_${id}`, kind: "user", text: prompt, at: startedAt },
      },
      {
        id: `evt_${id}_answer`,
        sessionId: id,
        label: "Response stream",
        at: startedAt,
        detail: answer,
      },
    ],
  };
}

test("a later part of the conversation names the session it starts", () => {
  const lines = assistantLines([
    session("sess_a", "2026-11-29T01:00:00Z", "first", "one"),
    session("sess_b", "2026-11-29T09:00:00Z", "second", "two"),
  ]);
  const starts = lines.filter((line) => line.startsConversation);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].startsConversation, "sess_b");
  assert.equal(starts[0].text, "second");
});

test("the divider says why the context changed and carries the handoff note", () => {
  const start = contextStartOf(
    {
      sessionId: "sess_a",
      nextSessionId: "sess_b",
      reason: "assistant",
      note: "预算导出做完了",
      contextTokens: 162000,
      at: "2026-11-29T09:00:00Z",
    },
    t,
  );
  assert.match(start.facts, /^conversation\.contextStart\.assistant · /);
  assert.deepEqual(start.note, {
    label: "conversation.contextStart.note",
    text: "预算导出做完了",
  });
  const labels = start.details.map((row) => row.label);
  assert.ok(labels.includes("conversation.contextStart.previousSize"));
  assert.ok(labels.includes("conversation.contextStart.rule"));
});

test("each reason reads as its own words; an unrecorded break still marks a new session", () => {
  assert.match(
    breakReasonText(
      { sessionId: "s", reason: "idle", idleSeconds: 5 * 3600 },
      t,
    ),
    /^conversation\.contextStart\.idle\(/,
  );
  assert.match(
    breakReasonText(
      { sessionId: "s", reason: "context_full", contextTokens: 150000 },
      t,
    ),
    /^conversation\.contextStart\.contextFull\(/,
  );
  assert.equal(
    breakReasonText({ sessionId: "s", reason: "person" }, t),
    "conversation.contextStart.person",
  );
  assert.equal(
    breakReasonText(undefined, t),
    "conversation.contextStart.unknown",
  );
  const unrecorded = contextStartOf(undefined, t);
  assert.equal(unrecorded.note, undefined);
  assert.ok(
    !unrecorded.details.some(
      (row) => row.label === "conversation.contextStart.carried",
    ),
    "an unrecorded break claims nothing carried over",
  );
});
