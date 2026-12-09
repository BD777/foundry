import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Ban, CircleCheck, MessagesSquare } from "lucide-react";
import type { PendingItem, PendingWriteOutcome } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { QuestionProse } from "../../components/conversation/question-fields";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { cn } from "../../lib/cn";
import { compactCountdown, compactWhen, fullWhen } from "../../lib/time-format";
import {
  pendingNoticeText,
  pendingResolved,
  pendingStatusKey,
} from "./pending-model";

import {
  connectorWriteOutcomeText,
  connectorWriteOutcome,
  connectorWriteView,
  useWriteDecisions,
} from "./connector-write-view";
import { PendingApprovalActions } from "./pending-approval-actions";
import type { PendingItems } from "./use-pending-items";

import {
  PendingCardBody,
  PendingCardFrame,
  PendingCardHeader,
  type PendingCardRowHeader,
} from "./pending-card-frame";

/**
 * One connector write outside what the session was granted (DEV-265): what
 * would be written where, where the request came from, and the person's
 * allow / don't allow. Allowing makes Foundry send the recorded request.
 */
export function ConnectorWriteItemCard({
  item,
  pending,
  rowHeader,
  sourceLine,
}: {
  item: PendingItem;
  pending: Pick<PendingItems, "decide" | "refresh" | "release">;
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const decidedNow = Boolean(item.decidedHere);
  const resolved = pendingResolved(item) || decidedNow;
  const detail = item.connectorWrite;
  const noticeText = pendingNoticeText(item, t);
  const view = connectorWriteView(item, t);
  const { account, from, operation, requestDetails, target, targetUrl } = view;
  const decisions = useWriteDecisions(pending, [item]);
  const outcome = connectorWriteOutcome(item);
  const error = decisions.errors[item.id]
    ? t("item.connectorWrite.failed", { error: decisions.errors[item.id] })
    : "";
  const busy = decisions.busy.has(item.id);
  const resolvedAt = decidedNow
    ? new Date().toISOString()
    : item.resolvedAt || item.updatedAt;
  const shownAt = resolved ? resolvedAt : (detail?.expiresAt ?? item.createdAt);
  const expiresIn = detail?.expiresAt
    ? compactCountdown(Date.parse(detail.expiresAt) - Date.now())
    : undefined;
  const heading = (
    <PendingCardHeader
      titleId={titleId}
      title={view.title}
      rowHeader={rowHeader}
      sourceLine={sourceLine}
      status={
        <Badge dot={false} size="xs" tone={resolved ? "neutral" : "warn"}>
          {t(
            decidedNow
              ? "state.done"
              : resolved
                ? pendingStatusKey(item)
                : "item.approvalStatus",
          )}
        </Badge>
      }
    />
  );
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      className="fdy-pending-item-connector-write"
      heading={heading}
      data-source={item.source}
      data-state={item.state}
      icon={
        <IconBox
          aria-hidden="true"
          className={resolved ? "opacity-60" : undefined}
          size="chat"
          tone={resolved ? "muted" : "warn"}
        >
          <MessagesSquare size={15} />
        </IconBox>
      }
    >
      <PendingCardBody
        rowHeader={rowHeader}
        actions={
          !resolved ? (
            <>
              <PendingApprovalActions
                actions={[
                  {
                    key: "allow",
                    label: t("item.connectorWrite.allow"),
                    positive: true,
                  },
                  { key: "decline", label: t("item.connectorWrite.decline") },
                ]}
                busy={busy}
                onAction={(key) =>
                  void decisions.decide([item], key === "allow")
                }
                sendingKey={busy ? "allow" : undefined}
              />
            </>
          ) : null
        }
        meta={
          <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
            <span className="text-ink-muted">{from}</span>
            <time
              className="tabular-nums"
              dateTime={shownAt}
              title={fullWhen(shownAt)}
            >
              {resolved
                ? t("item.resolved", {
                    state: t(decidedNow ? "state.done" : `state.${item.state}`),
                    when: compactWhen(resolvedAt),
                  })
                : detail?.expiresAt
                  ? expiresIn
                    ? t("item.connectorWrite.expires", { when: expiresIn })
                    : t("item.connectorWrite.expired", {
                        when: compactWhen(detail.expiresAt),
                      })
                  : t("item.connectorWrite.requested", {
                      when: compactWhen(item.createdAt),
                    })}
            </time>
            {noticeText ? (
              <span className="fdy-pending-item-card-sent">{noticeText}</span>
            ) : null}
          </MetaLine>
        }
      >
        <MetaLine className="text-xs leading-snug text-ink">
          <WriteFact
            label={t("item.connectorWrite.operationLabel")}
            value={operation}
          />
          <WriteFact
            label={t("item.connectorWrite.targetLabel")}
            value={target}
            url={targetUrl}
          />
          {account ? (
            <WriteFact
              label={t("item.connectorWrite.accountLabel")}
              value={account}
            />
          ) : null}
        </MetaLine>
        {detail?.text ? (
          <blockquote className="min-w-0 border-s-2 border-line-soft ps-2.5">
            <QuestionProse clamp={3} moreLabel={t("item.showMore")} size="sm">
              {detail.text}
            </QuestionProse>
          </blockquote>
        ) : null}
        {requestDetails ? (
          <Disclosure className="fdy-connector-write-body">
            <DisclosureSummary>
              {t("item.connectorWrite.bodyDetails")}
            </DisclosureSummary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere text-2xs text-ink-muted">
              {requestDetails}
            </pre>
          </Disclosure>
        ) : null}
        {outcome ? <WriteOutcome outcome={outcome} /> : null}
        {error ? (
          <p className="text-xs text-error" role="alert">
            {error}
          </p>
        ) : null}
      </PendingCardBody>
    </PendingCardFrame>
  );
}

/**
 * What became of one write, at a glance: a sent write has a check, a refused
 * one a "no" mark, and one that was allowed but not sent is a warning.
 */
export function WriteOutcome({ outcome }: { outcome: PendingWriteOutcome }) {
  const { t } = useTranslation("pending");
  const text = connectorWriteOutcomeText(outcome, t);
  if (outcome.status === "failed")
    return (
      <Alert data-outcome="failed" size="compact" title={text} tone="warning" />
    );
  const Icon = outcome.status === "declined" ? Ban : CircleCheck;
  return (
    <p
      className={cn(
        "flex min-w-0 items-start gap-1.5 text-xs leading-snug",
        outcome.status === "applied" ? "text-success-text" : "text-ink-muted",
      )}
      data-outcome={outcome.status}
      role="status"
    >
      <Icon aria-hidden="true" className="mt-px shrink-0" size={14} />
      <span className="min-w-0 wrap-anywhere">{text}</span>
    </p>
  );
}

export function WriteFact({
  label,
  value,
  url,
}: {
  label: string;
  value: string;
  url?: URL;
}) {
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <span className="shrink-0 text-ink-muted">{label}</span>{" "}
      {url ? (
        <a
          className="truncate underline-offset-2 hover:underline focus-visible:underline"
          href={url.href}
          title={url.href}
          target="_blank"
          rel="noreferrer"
        >
          {value}
        </a>
      ) : (
        <span className="truncate" title={value}>
          {value}
        </span>
      )}
    </span>
  );
}
