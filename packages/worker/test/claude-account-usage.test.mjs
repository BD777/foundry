import assert from "node:assert/strict";
import test from "node:test";
import { processLabels } from "@bd777/foundry-protocol";
import { claudeRateLimitUsage } from "../dist/harness/native/native-quota.js";
import { handleActiveClaudeMessage } from "../dist/session/runner/claude-messages.js";
import {
  clearOutOfBandSessionEventSink,
  setOutOfBandSessionEventSink,
} from "../dist/session/session-state.js";

const resetsAt = 1797015600;
const rateLimit = (info) => ({
  type: "rate_limit_event",
  rate_limit_info: info,
});

test("maps Claude's known unified windows with top-level fallback", () => {
  const result = claudeRateLimitUsage(
    rateLimit({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.04,
      resetsAt,
      overageDisabledReason: "org_level_disabled",
      unifiedWindows: {
        seven_day: { resetsAt: resetsAt + 60 },
        five_hour: { utilization: 0, resetsAt },
        seven_day_opus: { utilization: 0.8 },
        seven_day_sonnet: { utilization: 0.25 },
        seven_day_overage_included: { utilization: 1.2 },
        overage: { utilization: 0.12 },
        unknown_8h: { utilization: 0.5, resetsAt },
      },
    }),
  );
  assert.equal(result.status, "allowed_warning");
  assert.deepEqual(Object.keys(result).sort(), ["status", "windows"]);
  assert.deepEqual(
    result.windows.map(
      ({ id, windowMinutes, label, usedPercent, resetsAt }) => [
        id,
        windowMinutes,
        label,
        usedPercent,
        resetsAt,
      ],
    ),
    [
      ["five_hour", 300, undefined, 0, resetsAt],
      ["seven_day", 10080, undefined, 4, resetsAt + 60],
      ["seven_day_opus", 10080, "Opus", 80, undefined],
      ["seven_day_sonnet", 10080, "Sonnet", 25, undefined],
      ["seven_day_overage_included", 10080, undefined, 100, undefined],
      ["overage", undefined, undefined, 12, undefined],
    ],
  );
  assert.deepEqual(
    claudeRateLimitUsage(
      rateLimit({
        rateLimitType: "seven_day",
        utilization: 0.04,
        resetsAt,
      }),
    ),
    {
      windows: [
        {
          id: "seven_day",
          scope: "account",
          windowMinutes: 10080,
          usedPercent: 4,
          resetsAt,
        },
      ],
    },
  );
  assert.equal(
    claudeRateLimitUsage(rateLimit({ status: "rejected" })),
    undefined,
  );
  assert.equal(
    claudeRateLimitUsage(
      rateLimit({
        rateLimitType: "unknown_8h",
        unifiedWindows: { other: { utilization: 0.5 } },
      }),
    ),
    undefined,
  );
  assert.equal(claudeRateLimitUsage({ type: "result" }), undefined);
});

test("routes only changed account observations, both during and between turns", async () => {
  const emitted = [];
  const sink = (sessionId, event) => emitted.push({ sessionId, ...event });
  setOutOfBandSessionEventSink(sink);
  try {
    const runtime = {
      foundrySessionId: "session",
      pending: {
        liveness: { observe: () => [] },
        emit: async (label, detail, level, metadata, message) =>
          emitted.push({ label, detail, level, metadata, message }),
      },
    };
    const first = rateLimit({
      status: "allowed",
      rateLimitType: "seven_day",
      utilization: 0.04,
      resetsAt,
    });
    await handleActiveClaudeMessage(runtime, first);
    await handleActiveClaudeMessage(runtime, {
      ...first,
      uuid: "replay",
      rate_limit_info: { ...first.rate_limit_info, isUsingOverage: false },
    });
    await handleActiveClaudeMessage(runtime, rateLimit({}));
    assert.equal(emitted.length, 1);

    runtime.pending = undefined;
    await handleActiveClaudeMessage(runtime, first);
    const rejected = rateLimit({
      ...first.rate_limit_info,
      status: "rejected",
    });
    await handleActiveClaudeMessage(runtime, rejected);
    await handleActiveClaudeMessage(runtime, rejected);

    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].sessionId, "session");
    for (const [index, event] of emitted.entries()) {
      assert.equal(event.label, processLabels.modelRequestUsage);
      assert.equal(event.detail, "");
      assert.equal(event.message, undefined);
      assert.deepEqual(Object.keys(event.metadata), ["accountUsage"]);
      const { observedAt, ...usage } = event.metadata.accountUsage;
      assert.ok(Number.isFinite(Date.parse(observedAt)));
      assert.deepEqual(
        usage,
        claudeRateLimitUsage(index === 0 ? first : rejected),
      );
    }
  } finally {
    clearOutOfBandSessionEventSink(sink);
  }
});
