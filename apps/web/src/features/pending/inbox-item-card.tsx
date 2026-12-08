import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowUpRight, Inbox, RotateCcw, X } from "lucide-react";
import { ApiError, type PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { QuestionProse } from "../../components/conversation/question-fields";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { CompactTime } from "../../components/ui/compact-time";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import {
  pendingInboxReason,
  pendingResolved,
  pendingStatusKey,
  pendingTitle,
} from "./pending-model";

import type { PendingItems } from "./use-pending-items";
import {
  PendingCardBody,
  PendingCardFrame,
  PendingCardHeader,
  type PendingCardRowHeader,
} from "./pending-card-frame";

export function InboxItemCard({
  item,
  onOpenMessage,
  pending,
  rowHeader,
  sourceLine,
}: {
  item: PendingItem;
  onOpenMessage: (item: PendingItem) => void;
  pending: Pick<PendingItems, "changeState" | "retry">;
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
  const heading = (
    <PendingCardHeader
      titleId={titleId}
      title={pendingTitle(item, t)}
      rowHeader={rowHeader}
      sourceLine={sourceLine}
      status={
        <Badge
          dot={false}
          size="xs"
          tone={resolved ? "neutral" : failed ? "error" : "warn"}
        >
          {t(
            resolved
              ? pendingStatusKey(item)
              : failed
                ? "item.failedStatus"
                : "item.savedStatus",
          )}
        </Badge>
      }
    />
  );
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      className="fdy-pending-item-inbox"
      heading={heading}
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
      <PendingCardBody
        rowHeader={rowHeader}
        actions={
          !resolved ? (
            <>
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
            </>
          ) : null
        }
        meta={
          rowHeader ? null : (
            <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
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
          )
        }
      >
        <blockquote className="min-w-0 border-s-2 border-line-soft ps-2.5">
          <QuestionProse clamp={3} moreLabel={t("item.showMore")} size="sm">
            {item.excerpt || item.title}
          </QuestionProse>
        </blockquote>
        <p className="truncate text-xs text-ink-muted" title={reason}>
          {reason}
        </p>
        {item.context ? (
          <Disclosure>
            <DisclosureSummary>{t("item.inboxDetail")}</DisclosureSummary>
            <p className="max-h-[160px] overflow-auto text-2xs leading-[1.5] wrap-anywhere whitespace-pre-wrap text-ink-faint">
              {item.context}
            </p>
          </Disclosure>
        ) : null}
        {error ? <Alert size="compact" title={error} tone="error" /> : null}
      </PendingCardBody>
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
