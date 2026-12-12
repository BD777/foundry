import { useEffect, useState, type ReactNode } from "react";
import type { NativeAccountUsage } from "@bd777/foundry-protocol";
import { useTranslation } from "react-i18next";
import { ProgressMeter } from "./ui/progress-meter";
import { cn } from "../lib/cn";
import { compactCountdown } from "../lib/time-format";

export function AccountUsageWindows({
  windows,
  compact = false,
  footer,
  windowFooter,
  resetAsOf,
}: {
  windows: readonly NativeAccountUsage[];
  /** A denser sidebar layout; the account page keeps its default spacing. */
  compact?: boolean;
  /** Observation-level detail beside the last visible window’s reset time. */
  footer?: ReactNode;
  windowFooter?: (window: NativeAccountUsage, index: number) => ReactNode;
  /** Reuse the caller’s clock when it also tracks observation freshness. */
  resetAsOf?: number;
}) {
  const { t, i18n } = useTranslation("profiles");
  const [localNow, setLocalNow] = useState(Date.now);
  const tickLocally =
    resetAsOf === undefined &&
    windows.some((window) => Number.isFinite(window.resetsAt));
  useEffect(() => {
    if (!tickLocally) return;
    const update = () => setLocalNow(Date.now());
    update();
    const timer = window.setInterval(update, 30_000);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, [tickLocally]);
  const now = resetAsOf ?? localNow;
  return (
    <div
      className={cn("grid min-w-0 gap-3", compact && "gap-2")}
      data-compact={compact || undefined}
    >
      {windows.map((window, index) => {
        const minutes = window.windowMinutes;
        const duration =
          minutes && Number.isFinite(minutes) && minutes > 0
            ? minutes % 1440 === 0
              ? t("inspection.windowDays", { days: minutes / 1440 })
              : minutes % 60 === 0
                ? t("inspection.windowHours", { hours: minutes / 60 })
                : t("quota.windowMinutes", { minutes })
            : t("inspection.usageWindow");
        const label =
          window.id === "extra_usage" || window.id === "overage"
            ? t("quota.extraUsage")
            : window.label
              ? `${window.label} · ${duration}`
              : duration;
        const reset =
          window.resetsAt === undefined
            ? undefined
            : new Date(window.resetsAt * 1000);
        const resetTime = reset?.getTime();
        const hasReset = resetTime !== undefined && Number.isFinite(resetTime);
        const expired = hasReset && resetTime <= now;
        const countdown = hasReset
          ? compactCountdown(resetTime - now)
          : undefined;
        const known =
          !expired &&
          typeof window.usedPercent === "number" &&
          Number.isFinite(window.usedPercent) &&
          window.usedPercent >= 0 &&
          window.usedPercent <= 100;
        const percent = known ? window.usedPercent! : undefined;
        return (
          <div
            className={cn("grid min-w-0 gap-[5px]", compact && "gap-1")}
            key={window.id ?? index}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs">
              <span className="wrap-anywhere">{label}</span>
              <strong className="shrink-0 font-medium tabular-nums">
                {expired
                  ? t("quota.windowReset")
                  : known
                    ? t("inspection.used", {
                        percent: new Intl.NumberFormat(i18n.language, {
                          maximumFractionDigits: 1,
                        }).format(percent!),
                      })
                    : t("quota.unknown")}
              </strong>
            </div>
            {known ? (
              <ProgressMeter
                aria-label={`${label}: ${t("inspection.usageLabel")}`}
                max={100}
                value={percent}
              />
            ) : null}
            {(countdown && reset) ||
            (footer && index === windows.length - 1) ||
            windowFooter ? (
              <div className="flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-0.5 [&>small]:text-2xs [&>small]:text-ink-muted">
                {countdown && reset ? (
                  <small className="flex flex-wrap items-baseline gap-x-1 tabular-nums">
                    <time
                      className="whitespace-nowrap"
                      dateTime={reset.toISOString()}
                    >
                      {t("inspection.resets", {
                        time: reset.toLocaleString(i18n.language, {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                          hourCycle: "h23",
                        }),
                      })}
                    </time>
                    <span className="whitespace-nowrap">
                      <span aria-hidden="true">· </span>
                      {t("inspection.resetsIn", { duration: countdown })}
                    </span>
                  </small>
                ) : null}
                {windowFooter?.(window, index)}
                {index === windows.length - 1 ? footer : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
