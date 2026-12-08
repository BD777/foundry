import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  NativeAccountInspection,
  NativeAccountUsage,
  ObservedAccountUsage,
} from "@bd777/foundry-protocol";
import { ApiError, inspectDeviceAccount } from "../../../api";
import { relativeWhen } from "../../../lib/time-format";
import { runtimeMeta } from "../../../components/agent-runtime/runtime-mark";
import { AccountUsageWindows } from "../../../components/account-usage-windows";
import { Alert } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { HelpHint } from "../../../components/ui/help-hint";
import {
  ContextHeading,
  ContextSection,
} from "../../../components/ui/context-card";
import {
  accountUsageKey,
  type AccountUsageTarget,
} from "./chat-account-usage-model";

const ttlMs = 60_000;
const usageNote = "text-2xs wrap-anywhere text-ink-muted";
export function ChatAccountUsage({
  target,
  completion,
}: {
  target: AccountUsageTarget;
  completion?: string;
}) {
  // The inner component's entire state belongs to one native identity.
  return (
    <AccountUsage
      key={accountUsageKey(target)}
      target={target}
      completion={completion}
    />
  );
}
function AccountUsage({
  target,
  completion,
}: {
  target: AccountUsageTarget;
  completion?: string;
}) {
  const { t, i18n } = useTranslation("profiles");
  const [result, setResult] = useState<NativeAccountInspection>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const pending = useRef(false);
  const checked = useRef(0);
  const mounted = useRef(true);
  const online = useRef(target.online);
  online.current = target.online;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = useCallback(
    async (force = false) => {
      if (
        !online.current ||
        pending.current ||
        (!force && Date.now() - checked.current < ttlMs)
      )
        return;
      pending.current = true;
      setLoading(true);
      setFailed(false);
      try {
        const value = await inspectDeviceAccount(
          target.deviceId,
          target.runtime,
          undefined,
          {
            profileId: target.profileId,
            runtimeGeneration: target.generation,
            refresh: force,
          },
        );
        if (!mounted.current) return;
        if (value.runtimeGeneration !== target.generation) {
          setResult(undefined);
          setFailed(true);
          return;
        }
        checked.current = Date.now();
        setNow(Date.now());
        setResult(value);
      } catch (error) {
        if (mounted.current) {
          setFailed(true);
          if (
            error instanceof ApiError &&
            [401, 403, 404, 409].includes(error.status)
          )
            setResult(undefined);
        }
        // Back off automatic focus/completion retries, but keep the manual action available.
        checked.current = Date.now();
      } finally {
        pending.current = false;
        if (mounted.current) setLoading(false);
      }
    },
    [target.deviceId, target.generation, target.profileId, target.runtime],
  );
  useEffect(() => {
    void refresh();
  }, [refresh, target.online, completion]);
  useEffect(() => {
    const focus = () => {
      void refresh();
    };
    window.addEventListener("focus", focus);
    // Re-evaluate staleness only. This timer never starts a native process.
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      window.removeEventListener("focus", focus);
      window.clearInterval(timer);
    };
  }, [refresh]);
  // A profile name/local_login alone does not prove subscription authentication.
  if (result?.authMode !== "subscription") return null;
  const age = now - Date.parse(result.checkedAt);
  const stale =
    failed ||
    !target.online ||
    !Number.isFinite(age) ||
    age >= ttlMs ||
    result.usage.some((w) => w.resetsAt && w.resetsAt * 1000 <= now);
  const status = !target.online
    ? t("quota.offline")
    : failed
      ? t("quota.failed")
      : result.quotaReason === "renewal_pending"
        ? t("quota.renewal")
        : result.quotaStatus === "unsupported"
          ? t("quota.unsupported")
          : result.quotaStatus !== "supported"
            ? t("quota.unavailable")
            : stale
              ? t("quota.stale")
              : result.quotaMayBeCached
                ? t("quota.nativeSnapshot")
                : undefined;
  return (
    <AccountUsageSection
      scope={`${runtimeMeta(target.runtime).label}${result.plan ? ` · ${result.plan}` : ""} · ${t("quota.accountScope")}`}
      scopeTitle={result.accountLabel}
      loading={loading}
      status={status}
      warning={failed || !target.online}
      windows={result.usage}
      resetAsOf={now}
      action={
        <Button
          size="icon"
          variant="ghost"
          busy={loading}
          disabled={!target.online}
          onClick={() => void refresh(true)}
          aria-label={t("quota.refresh")}
          title={t("quota.refresh")}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </Button>
      }
      footer={
        <small className={usageNote}>
          {t("quota.observed", {
            time: new Date(result.checkedAt).toLocaleTimeString(i18n.language, {
              hour: "2-digit",
              minute: "2-digit",
            }),
          })}
        </small>
      }
    />
  );
}

export function ChatObservedAccountUsage({
  usage,
}: {
  usage: ObservedAccountUsage;
}) {
  const { t } = useTranslation("profiles");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 30_000);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, []);
  const rejected = usage.status === "rejected";
  const allReset = usage.windows.every(
    (window) => window.resetsAt && window.resetsAt * 1000 <= now,
  );
  return (
    <AccountUsageSection
      scope={t("quota.accountScope")}
      status={
        rejected
          ? t(
              allReset
                ? "quota.limitReachedAtObservation"
                : "quota.limitReached",
            )
          : undefined
      }
      warning={rejected && !allReset}
      windows={usage.windows}
      resetAsOf={now}
      action={
        <HelpHint icon="notice" label={t("quota.observationHint")}>
          {t("quota.sessionObservation", {
            time: relativeWhen(usage.observedAt, now),
          })}{" "}
          {t("quota.gatewayScope")}
        </HelpHint>
      }
    />
  );
}

function AccountUsageSection({
  scope,
  scopeTitle,
  loading,
  status,
  warning,
  windows,
  resetAsOf,
  action,
  footer,
}: {
  scope: string;
  scopeTitle?: string;
  loading?: boolean;
  status?: string;
  warning?: boolean;
  windows: readonly NativeAccountUsage[];
  resetAsOf?: number;
  action?: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useTranslation("profiles");
  const [expanded, setExpanded] = useState(false);
  return (
    <ContextSection
      className="grid gap-1.5"
      aria-label={t("quota.title")}
      aria-busy={loading}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1.5">
        <ContextHeading className="mb-0">{t("quota.title")}</ContextHeading>
        <p className={usageNote} title={scopeTitle}>
          {scope}
        </p>
        {action}
      </div>
      {status ? (
        <Alert
          size="compact"
          title={status}
          tone={warning ? "warning" : "info"}
        />
      ) : null}
      <AccountUsageWindows
        windows={expanded ? windows : windows.slice(0, 2)}
        compact
        footer={footer}
        resetAsOf={resetAsOf}
      />
      {windows.length > 2 ? (
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? t("quota.less")
            : t("quota.more", { count: windows.length - 2 })}
        </Button>
      ) : null}
    </ContextSection>
  );
}
