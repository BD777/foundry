/** Account quota reported by the native runtime. */
import type {
  NativeAccountUsage,
  ObservedAccountUsage,
} from "@bd777/foundry-protocol";

const record = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, 160)
    : undefined;
const percent = (value: unknown): number | undefined =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 100
    ? value
    : undefined;
const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;

export function codexQuotaWindows(result: unknown): NativeAccountUsage[] {
  const response = record(result);
  const buckets = record(response?.rateLimitsByLimitId);
  const legacy = record(response?.rateLimits);
  const entries =
    buckets && Object.keys(buckets).length
      ? Object.entries(buckets)
      : legacy
        ? [[text(legacy.limitId) ?? "codex", legacy] as const]
        : [];
  return entries.flatMap(([key, value]) => {
    const bucket = record(value);
    if (!bucket) return [];
    return ["primary", "secondary"].flatMap((slot) => {
      const window = record(bucket[slot]);
      if (!window) return [];
      return [
        {
          id: `${key}:${slot}`,
          scope: key === "codex" ? ("account" as const) : ("unknown" as const),
          label:
            text(bucket.limitName) ?? (key === "codex" ? undefined : text(key)),
          usedPercent: percent(window.usedPercent),
          windowMinutes: positive(window.windowDurationMins),
          resetsAt: positive(window.resetsAt),
        },
      ];
    });
  });
}

const claudeQuotaDefinitions: readonly {
  id: string;
  windowMinutes: number;
  label?: string;
  scope: NativeAccountUsage["scope"];
}[] = [
  { id: "five_hour", windowMinutes: 300, scope: "account" },
  { id: "seven_day", windowMinutes: 10080, scope: "account" },
  {
    id: "seven_day_oauth_apps",
    windowMinutes: 10080,
    label: "OAuth apps",
    scope: "unknown",
  },
  { id: "seven_day_opus", windowMinutes: 10080, label: "Opus", scope: "model" },
  {
    id: "seven_day_sonnet",
    windowMinutes: 10080,
    label: "Sonnet",
    scope: "model",
  },
];
const claudeRateLimitDefinitions = [
  ...claudeQuotaDefinitions,
  // Claude Code labels this window "Fable limit" (overage-included models).
  {
    id: "seven_day_overage_included",
    windowMinutes: 10080,
    label: "Fable",
    scope: "model" as const,
  },
  { id: "overage", scope: "unknown" as const },
];

export function claudeQuotaWindows(result: unknown): NativeAccountUsage[] {
  const response = record(result);
  if (response?.rate_limits_available !== true) return [];
  const limits = record(response.rate_limits);
  if (!limits) return [];
  const windows: NativeAccountUsage[] = [];
  const append = (
    id: string,
    value: unknown,
    windowMinutes?: number,
    label?: string,
    scope: NativeAccountUsage["scope"] = "unknown",
  ) => {
    const window = record(value);
    if (!window) return;
    const reset =
      typeof window.resets_at === "string"
        ? Date.parse(window.resets_at) / 1000
        : undefined;
    windows.push({
      id,
      label,
      scope,
      usedPercent: percent(window.utilization),
      windowMinutes,
      resetsAt: positive(reset),
    });
  };
  for (const { id, windowMinutes, label, scope } of claudeQuotaDefinitions)
    append(id, limits[id], windowMinutes, label, scope);
  if (Array.isArray(limits.model_scoped)) {
    const names = new Map<string, number>();
    for (const row of limits.model_scoped) {
      const label = text(row?.display_name);
      if (!label) continue;
      const count = names.get(label) ?? 0;
      names.set(label, count + 1);
      append(`model:${label}:${count}`, row, 10080, label, "model");
    }
  }
  if (limits.extra_usage?.is_enabled === true) {
    append("extra_usage", limits.extra_usage);
  }
  return windows;
}

/** A used fraction can exceed 1 once a window is over its limit. */
function fractionUsed(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(Math.min(value, 1) * 1000) / 10
    : undefined;
}

/** Claude's response rate-limit fields use fractions and Unix seconds. */
export function claudeRateLimitUsage(
  message: unknown,
): Omit<ObservedAccountUsage, "observedAt"> | undefined {
  const event = record(message);
  if (event?.type !== "rate_limit_event") return;
  const info = record(event.rate_limit_info);
  if (!info) return;
  const unified = record(info.unifiedWindows);
  const windows: NativeAccountUsage[] = [];
  // Iterate SDK window definitions for stable ordering and known durations.
  for (const definition of claudeRateLimitDefinitions) {
    const window = record(unified?.[definition.id]);
    const top = info.rateLimitType === definition.id ? info : undefined;
    if (!window && !top) continue;
    windows.push({
      ...definition,
      usedPercent:
        fractionUsed(window?.utilization) ?? fractionUsed(top?.utilization),
      resetsAt: positive(window?.resetsAt) ?? positive(top?.resetsAt),
    });
  }
  if (!windows.length) return;
  const status: unknown = info.status;
  return {
    windows,
    ...(status === "allowed" ||
    status === "allowed_warning" ||
    status === "rejected"
      ? { status }
      : {}),
  };
}

function antigravityWindowMinutes(window: unknown): number | undefined {
  if (typeof window !== "string") return undefined;
  const key = window.trim().toLowerCase();
  if (key === "weekly" || key === "week") return 10080;
  if (key === "daily" || key === "day") return 1440;
  const hours = /^(\d+)h$/.exec(key);
  if (hours) return positive(Number(hours[1]) * 60);
  const days = /^(\d+)d$/.exec(key);
  if (days) return positive(Number(days[1]) * 1440);
  return undefined;
}

export function antigravityQuotaWindows(result: unknown): NativeAccountUsage[] {
  const response = record(result);
  const data = record(record(response?.command)?.data) ?? response;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const windows: NativeAccountUsage[] = [];
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    const label = text(group.name);
    const groupRows: NativeAccountUsage[] = [];
    for (const rawBucket of group.buckets) {
      const bucket = record(rawBucket);
      if (!bucket) continue;
      const id = text(bucket.id);
      if (!id) continue;
      const remaining = bucket.remaining_fraction;
      const usedPercent =
        typeof remaining === "number" &&
        Number.isFinite(remaining) &&
        remaining >= 0 &&
        remaining <= 1
          ? Math.round((1 - remaining) * 1000) / 10
          : undefined;
      const reset =
        typeof bucket.reset_time === "string"
          ? Date.parse(bucket.reset_time) / 1000
          : undefined;
      groupRows.push({
        id,
        label,
        scope: "unknown",
        usedPercent,
        windowMinutes: antigravityWindowMinutes(bucket.window),
        resetsAt: positive(reset),
      });
    }
    groupRows.sort(
      (a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity),
    );
    windows.push(...groupRows);
  }
  return windows;
}
