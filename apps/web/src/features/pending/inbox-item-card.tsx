import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowUpRight, Inbox, RotateCcw, X } from "lucide-react";
import { ApiError, type PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { cn } from "../../lib/cn";
import { CompactTime } from "../../components/ui/compact-time";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import {
  pendingInboxReason,
  pendingOrigin,
  pendingResolved,
} from "./pending-model";

import type { PendingItems } from "./use-pending-items";
import {
  PendingCardFrame,
  type PendingCardRowHeader,
} from "./pending-card-frame";

/**
 * A saved message the assistant did not process: its words and why on one
 * line, then retry (the one thing to do), not-process (which closes it) and
 * its last attempt in one row of equal-size actions; the attempt's error
 * sits behind a disclosure on its own line, never among the buttons.
 */
export function InboxItemCard({
  item,
  onOpenMessage,
  inItem,
  pending,
  showOrigin,
  rowHeader,
  sourceLine,
}: {
  item: PendingItem;
  inItem?: boolean;
  onOpenMessage: (item: PendingItem) => void;
  pending: Pick<PendingItems, "changeState" | "retry">;
  showOrigin: boolean;
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const [busy, setBusy] = useState<"" | "retry" | "dismiss">("");
  const [error, setError] = useState("");
  const resolved = pendingResolved(item);
  const resolvedAt = item.resolvedAt || item.updatedAt;
  const failed = Boolean(item.failureCategory) || item.rule === "canceled";
  const reason = pendingInboxReason(item, t);
  // The time the message was sent, not when its item was recorded (DEV-254).
  const when = item.messageAt || item.createdAt;
  const origin = pendingOrigin(
    item,
    t("page.untitled"),
    t("page.personal"),
    t("page.defaultAssistant"),
  );
  const run = async (action: "retry" | "dismiss") => {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      if (action === "retry") await pending.retry(item);
      else await pending.changeState(item, "dismissed");
    } catch (reason) {
      setError(
        action === "retry"
          ? inboxRetryMessage(reason, t)
          : t("item.inboxDismissFailed"),
      );
    } finally {
      setBusy("");
    }
  };
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      className="fdy-pending-item-inbox"
      standaloneClassName="grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-4 py-3.5 not-first:border-t not-first:border-line-soft max-[640px]:px-3"
      data-source={item.source}
      data-state={item.state}
      icon={
        <IconBox
          aria-hidden="true"
          className={resolved ? "opacity-60" : undefined}
          size="chat"
          tone={resolved ? "muted" : failed ? "error" : "warn"}
        >
          <Inbox size={15} />
        </IconBox>
      }
    >
      <div className="grid min-w-0 gap-1.5">
        {rowHeader ? (
          <p className="text-xs text-ink-muted">{reason}</p>
        ) : (
          <p
            className="flex min-w-0 items-baseline text-sm leading-[1.45]"
            id={titleId}
          >
            <span
              className={cn(
                "min-w-0 truncate font-semibold",
                resolved ? "text-ink-muted" : "text-ink",
              )}
              title={item.title}
            >
              “{item.title}”
            </span>
            <span className="shrink-0 whitespace-nowrap text-ink-muted">
              {" · "}
              {reason}
            </span>
          </p>
        )}
        {sourceLine}
        {inItem ? (
          !rowHeader ||
          (item.excerpt && item.excerpt.trim() !== item.title.trim()) ? (
            <ClampedText clamp={3} size="xs">
              {item.excerpt || item.title}
            </ClampedText>
          ) : null
        ) : null}
        {rowHeader ? null : (
          <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
            {showOrigin ? (
              <span className="text-ink">
                {t(`item.origin.${origin.kind}`, { name: origin.name })}
              </span>
            ) : null}
            {resolved ? (
              <time
                className="tabular-nums"
                dateTime={resolvedAt}
                title={fullWhen(resolvedAt)}
              >
                {t("item.resolved", {
                  state: t(`state.${item.state}`),
                  when: relativeWhen(resolvedAt),
                })}
              </time>
            ) : (
              <CompactTime at={when} />
            )}
          </MetaLine>
        )}
        {!resolved ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Button
              data-busy={busy === "retry" ? "true" : undefined}
              disabled={Boolean(busy)}
              onClick={() => void run("retry")}
              size="sm"
            >
              <RotateCcw aria-hidden="true" size={14} />
              {t("item.inboxRetry")}
            </Button>
            <Button
              disabled={Boolean(busy)}
              onClick={() => void run("dismiss")}
              size="sm"
              variant="ghost"
            >
              <X aria-hidden="true" size={14} />
              {t("item.inboxDismiss")}
            </Button>
            {item.sessionId ? (
              <Button
                disabled={Boolean(busy)}
                onClick={() => onOpenMessage(item)}
                size="sm"
                variant="ghost"
              >
                <ArrowUpRight aria-hidden="true" size={14} />
                {t("item.inboxOpenAttempt")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {item.context ? (
          <Disclosure>
            <DisclosureSummary>{t("item.inboxDetail")}</DisclosureSummary>
            <p className="max-h-[160px] overflow-auto text-2xs leading-[1.5] wrap-anywhere whitespace-pre-wrap text-ink-faint">
              {item.context}
            </p>
          </Disclosure>
        ) : null}
        {error ? <Alert size="compact" title={error} tone="error" /> : null}
      </div>
    </PendingCardFrame>
  );
}

/** A refused retry says why in the person's words, never the server's (DEV-254). */
function inboxRetryMessage(reason: unknown, t: TFunction<"pending">): string {
  const code = reason instanceof ApiError ? reason.code : undefined;
  if (code === "inbox_retry_not_settled")
    return t("item.inboxRetryRefusal.notSettled");
  if (code === "inbox_retry_changed")
    return t("item.inboxRetryRefusal.changed");
  return t("item.inboxRetryRefusal.failed");
}
