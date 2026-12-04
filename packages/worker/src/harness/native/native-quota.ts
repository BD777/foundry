/** Native quota responses only. Never derive account quota from session tokens. */
import type { NativeAccountUsage } from "@bd777/foundry-protocol";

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
      usedPercent: percent(window.utilization),
      windowMinutes,
      resetsAt: positive(reset),
    });
  };
  // Durations are defined by the SDK fields, never guessed from a model name.
  append("five_hour", limits.five_hour, 300);
  append("seven_day", limits.seven_day, 10080);
  append(
    "seven_day_oauth_apps",
    limits.seven_day_oauth_apps,
    10080,
    "OAuth apps",
  );
  append("seven_day_opus", limits.seven_day_opus, 10080, "Opus");
  append("seven_day_sonnet", limits.seven_day_sonnet, 10080, "Sonnet");
  if (Array.isArray(limits.model_scoped)) {
    const names = new Map<string, number>();
    for (const row of limits.model_scoped) {
      const label = text(row?.display_name);
      if (!label) continue;
      const count = names.get(label) ?? 0;
      names.set(label, count + 1);
      append(`model:${label}:${count}`, row, 10080, label);
    }
  }
  if (limits.extra_usage?.is_enabled === true) {
    append("extra_usage", limits.extra_usage);
  }
  return windows;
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
