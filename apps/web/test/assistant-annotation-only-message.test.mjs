// A message that is only comments on an earlier answer stays in the
// assistant home (dev, 2026-11-28, assistant home 07:18:58, shortened): the
// person sent four annotations with no request text. Stripping the
// annotation wrapper left empty text, and the home dropped the message, so
// the assistant's "Annotation 1 …" reply followed its previous answer with
// nothing in between.
import assert from "node:assert/strict";
import test from "node:test";

const model = await import("../src/features/personal-agent/assistant-model.ts");

const sessionId = "sess_pa_home";
const inputId = "18304ec4-36be-5f92-8ee0-290bab68a265";
const annotation = {
  id: "84facd58-8cdb-4787-b09c-163a49231630",
  selectedText: "日会前问完成时间",
  comment: "我也问了，他没回复。就这样吧。",
  sourceEventId: `${sessionId}:evt_answer`,
  startOffset: 127,
  endOffset: 168,
};
const prompt = [
  "# Response annotations:",
  "Each item contains text selected from an earlier Codex response and may include a user comment.",
  "<response-annotations>",
  JSON.stringify([
    {
      id: annotation.id,
      text: annotation.selectedText,
      annotation: annotation.comment,
    },
  ]),
  "</response-annotations>",
  "",
  "## My request:",
  "",
].join("\n");

test("a message of comments only stays in the home with its comments", () => {
  const lines = model.assistantLines([
    {
      id: sessionId,
      workspaceId: "ws_pa",
      status: "completed",
      source: "chat",
      startedAt: "2026-11-28T07:18:58.219Z",
      input: { id: inputId, prompt, annotations: [annotation] },
      events: [
        {
          id: `evt_${inputId}`,
          sessionId,
          at: "2026-11-28T07:18:58.219Z",
          label: "User message",
          detail: "",
          level: "info",
          metadata: { inputSource: { kind: "person" } },
          message: {
            id: inputId,
            kind: "user",
            text: prompt,
            at: "2026-11-28T07:18:58.219Z",
            annotations: [annotation],
          },
        },
        {
          id: `evt_${sessionId}_${inputId}_response_stream`,
          sessionId,
          at: "2026-11-28T07:19:30.000Z",
          label: "Response stream",
          detail: "Annotation 1 行，你问过了。",
          level: "info",
        },
      ],
    },
  ]);
  const person = lines.filter((line) => line.role === "person");
  assert.equal(person.length, 1, JSON.stringify(lines));
  assert.equal(person[0].text.trim(), "");
  assert.equal(person[0].annotations?.length, 1);
  assert.equal(person[0].annotations[0].comment, annotation.comment);
});
