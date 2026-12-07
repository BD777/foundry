import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);
const { markdownPreview } =
  await import("../src/components/conversation/markdown-preview.ts");

test("a fenced diagram before prose contributes no source to the preview", () => {
  assert.deepEqual(
    markdownPreview(
      "```mermaid\ngraph TD; A-->B\n```\n\n**Ready** to review.\nAnother line.",
    ),
    { kind: "text", text: "Ready to review." },
  );
});

test("a code-only excerpt has a label kind even if its fence is clipped", () => {
  assert.deepEqual(markdownPreview("```mermaid\ngraph TD; A-->B"), {
    kind: "diagram",
  });
  assert.deepEqual(markdownPreview("~~~js\nlet x = 1;\n~~~"), {
    kind: "code",
  });
});

test("a preview keeps inline code and link labels and drops annotation syntax", () => {
  const excerpt =
    '> steer 收到 :codex-annotation{index="1" id="2d04931b"} `prof_1df8dfaa` [已更新](/profiles).';
  assert.deepEqual(markdownPreview(excerpt), {
    kind: "text",
    text: "steer 收到 prof_1df8dfaa 已更新.",
  });
  assert.deepEqual(
    markdownPreview('收到 :codex-annotation{index="1" id="2d049'),
    {
      kind: "text",
      text: "收到",
    },
  );
});
