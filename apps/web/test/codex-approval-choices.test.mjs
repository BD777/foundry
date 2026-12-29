import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register("./bundler-resolve.mjs", import.meta.url);

const { i18n } = await import("../src/i18n/index.ts");
const { codexApprovalOptions } = await import("../src/lib/runtime-options.ts");
const { effortLabel } = await import("../src/lib/agent-effort.ts");

test("automatic review is a choice of its own beside asking the person", async () => {
  for (const language of ["en", "zh-CN"]) {
    await i18n.changeLanguage(language);
    const options = codexApprovalOptions();
    assert.deepEqual(
      options.map((option) => option.value),
      ["untrusted", "on-request", "auto-review", "never"],
    );
    for (const { label, value } of options) {
      assert.notEqual(label, value, language);
      const summary = i18n.t(`agents:codexApprovalSummary.${value}`);
      assert.equal(summary.includes("codexApprovalSummary"), false, value);
    }
    assert.notEqual(effortLabel("persistent"), "persistent");
  }
});
