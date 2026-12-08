import type {
  ModelProviderLimits,
  ModelProviderModelSettings,
  ProfileModelPrice,
} from "@bd777/foundry-protocol";

export const limitFields = {
  qpm: { step: 1, min: 1, max: 1_000_000_000 },
  tpm: { step: 1, min: 1, max: 1_000_000_000 },
  maxConcurrency: { step: 1, min: 1, max: 1_000_000 },
  monthlyBudgetUsdMicros: {
    step: 0.000001,
    min: 0.000001,
    max: Number.MAX_SAFE_INTEGER / 1_000_000,
  },
} satisfies Record<
  keyof ModelProviderLimits,
  { step: number; min: number; max: number }
>;
export const limitKeys = Object.keys(
  limitFields,
) as (keyof ModelProviderLimits)[];
export const priceKeys = [
  "inputPerMillion",
  "outputPerMillion",
  "cacheReadPerMillion",
  "cacheWritePerMillion",
] as const satisfies readonly (keyof ProfileModelPrice)[];

export type ScopeDraft = Record<
  keyof ModelProviderLimits | keyof ProfileModelPrice,
  string
>;

export function providerScopeDraft(
  scope?: ModelProviderModelSettings,
): ScopeDraft {
  const budget = scope?.limits?.monthlyBudgetUsdMicros;
  return {
    qpm: scope?.limits?.qpm?.toString() ?? "",
    tpm: scope?.limits?.tpm?.toString() ?? "",
    maxConcurrency: scope?.limits?.maxConcurrency?.toString() ?? "",
    monthlyBudgetUsdMicros:
      budget === undefined ? "" : String(budget / 1_000_000),
    inputPerMillion: scope?.price?.inputPerMillion.toString() ?? "",
    outputPerMillion: scope?.price?.outputPerMillion.toString() ?? "",
    cacheReadPerMillion: scope?.price?.cacheReadPerMillion.toString() ?? "",
    cacheWritePerMillion: scope?.price?.cacheWritePerMillion.toString() ?? "",
  };
}

export function parseProviderScope(
  draft: ScopeDraft,
): ModelProviderModelSettings {
  const limits: ModelProviderLimits = {};
  for (const key of limitKeys) {
    if (draft[key] === "") continue;
    const amount = Number(draft[key]);
    const value =
      key === "monthlyBudgetUsdMicros"
        ? Math.round(amount * 1_000_000)
        : amount;
    const { min, max } = limitFields[key];
    if (!Number.isSafeInteger(value) || amount < min || amount > max) {
      throw new Error(key);
    }
    limits[key] = value;
  }
  const priced = priceKeys.some((key) => draft[key] !== "");
  const price = {
    inputPerMillion: Number(draft.inputPerMillion),
    outputPerMillion: Number(draft.outputPerMillion),
    cacheReadPerMillion: Number(draft.cacheReadPerMillion),
    cacheWritePerMillion: Number(draft.cacheWritePerMillion),
  };
  if (
    priced &&
    priceKeys.some(
      (key) =>
        draft[key] === "" || !Number.isFinite(price[key]) || price[key] < 0,
    )
  ) {
    throw new Error("price");
  }
  return {
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(priced ? { price } : {}),
  };
}
