import assert from "node:assert/strict";
import test from "node:test";
import { modelAdmissionDetail } from "../src/lib/model-admission.ts";
import {
  parseProviderScope,
  providerScopeDraft,
} from "../src/features/profiles/provider-limit-fields.ts";

test("admission copy distinguishes threshold with reset from unknown usage", () => {
  const option = {
    profileId: "codex",
    account: "Studio",
    runtime: "codex",
    costClass: "subscription",
  };
  assert.match(
    modelAdmissionDetail({ ...option, status: "available" }),
    /unknown/i,
  );
  assert.equal(
    modelAdmissionDetail({ ...option, status: "available", usedPercent: 0 }),
    undefined,
  );
  assert.match(
    modelAdmissionDetail({
      ...option,
      status: "subscription_threshold",
      resetsAt: 1_800_000_000,
    }),
    /threshold.*resets/i,
  );
});

test("blank limits and price stay optional, while explicit zero prices survive", () => {
  assert.deepEqual(parseProviderScope(providerScopeDraft()), {});
  const values = {
    limits: { monthlyBudgetUsdMicros: 12_345_678, qpm: 60, maxConcurrency: 3 },
    price: {
      inputPerMillion: 0.25,
      outputPerMillion: 2,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    },
  };
  assert.deepEqual(parseProviderScope(providerScopeDraft(values)), values);
  assert.throws(
    () => parseProviderScope({ ...providerScopeDraft(), inputPerMillion: "0" }),
    /price/,
  );
});
