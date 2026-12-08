import { i18n } from "../../i18n";
import { clockTime, compactWhen, fullWhen } from "../../lib/time-format";

/** Ignore missing/invalid legacy dates and keep the most recent known activity. */
export function latestChatTime(
  values: (string | undefined)[],
): string | undefined {
  const timestamps = values
    .map((value) => (value ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  return timestamps.length
    ? new Date(Math.max(...timestamps)).toISOString()
    : undefined;
}

export interface ChatUpdateTime {
  label: string;
  title: string;
  dateTime?: string;
}

export function chatUpdateTime(
  value: string | undefined,
  now = new Date(),
): ChatUpdateTime {
  const label = compactWhen(value, now.getTime());
  if (label) {
    return {
      label,
      dateTime: value,
      title: i18n.t("chat:time.updatedAt", {
        time: fullWhen(value),
      }),
    };
  }
  // A stored duration has no reference date; subtracting it from now invents
  // a fresh timestamp every render. Wait for native history to supply one.
  return {
    label: i18n.t("chat:time.unknown"),
    title: i18n.t("chat:time.unknownTitle"),
  };
}

/** A clock time, with the date when it is not today's. */
export function noteTime(at: Date, now: Date): string {
  return clockTime(at, { date: "2-digit", now, hour12: false });
}
