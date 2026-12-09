import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessagesSquare } from "lucide-react";
import type { PendingItem } from "../../api";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { compactCountdown, compactWhen } from "../../lib/time-format";
import {
  ConnectorWriteItemCard,
  WriteOutcome,
} from "./connector-write-item-card";
import {
  connectorWriteOutcome,
  connectorWriteRowLine,
  connectorWriteShortOperation,
  connectorWriteView,
  useWriteDecisions,
} from "./connector-write-view";
import {
  PendingCardBody,
  PendingCardFrame,
  PendingCardHeader,
  type PendingCardRowHeader,
} from "./pending-card-frame";
import { PendingApprovalActions } from "./pending-approval-actions";
import { pendingNoticeText } from "./pending-model";
import type { PendingItems } from "./use-pending-items";

/** A connector write's card: one card for the several writes of one group. */
export function ConnectorWriteCard({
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
  const writes = item.writeSet;
  if (!writes || writes.length < 2)
    return (
      <ConnectorWriteItemCard
        item={item}
        pending={pending}
        rowHeader={rowHeader}
        sourceLine={sourceLine}
      />
    );
  return (
    <ConnectorWriteSetCard
      key={writes.map((write) => write.id).join(":")}
      pending={pending}
      rowHeader={rowHeader}
      sourceLine={sourceLine}
      writes={writes}
    />
  );
}

/**
 * Several connector writes one session made for one purpose (DEV-412), on
 * one card: each write with what it does, its request details and its own
 * Allow / Don't allow, and "Allow all" for the ones still waiting. Every
 * write is answered, replayed and reported on its own.
 */
export function ConnectorWriteSetCard({
  writes,
  pending,
  rowHeader,
  sourceLine,
}: {
  writes: readonly PendingItem[];
  pending: Pick<PendingItems, "decide" | "refresh" | "release">;
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const decisions = useWriteDecisions(pending, writes);
  const views = writes.map((write) => connectorWriteView(write, t));
  const outcomes = writes.map((write) => connectorWriteOutcome(write));
  const decided = outcomes.filter(Boolean).length;
  const allDecided = decided === writes.length;
  const waiting = writes.filter((_, index) => !outcomes[index]);
  const busy = writes.some((write) => decisions.busy.has(write.id));
  const fallbackTitle = t("item.connectorWrite.title");
  // A row's own title is the session's sentence or the connector's operation
  // name; without either, the request line is all there is to say.
  const ownTitle = views.map((view) => view.title !== fallbackTitle);
  const rowTitles = views.map((view, index) =>
    ownTitle[index]
      ? view.title
      : connectorWriteShortOperation(writes[index]!, view),
  );
  const rowLines = writes.map((write, index) =>
    connectorWriteRowLine(write, views[index]!, ownTitle[index]!),
  );
  const details = views.map((view, index) => {
    const detail = writes[index]!.connectorWrite;
    const requestLine =
      detail?.purpose && !detail.operationNamed ? view.operation : "";
    return [requestLine, view.requestDetails].filter(Boolean).join("\n\n");
  });
  const sameDetails = details.every(Boolean) && new Set(details).size === 1;
  const first = writes[0]!;
  const expiresAt = allDecided
    ? undefined
    : writes
        .map((write) => write.connectorWrite?.expiresAt)
        .filter((value): value is string => Boolean(value))
        .sort()[0];
  const expiresIn = expiresAt
    ? compactCountdown(Date.parse(expiresAt) - Date.now())
    : undefined;
  const noticeText = pendingNoticeText(first, t);
  const title = allDecided
    ? t("item.writeSet.decidedTitle", { count: writes.length })
    : t("item.writeSet.title", { count: writes.length });
  const status = allDecided
    ? t("state.done")
    : decided
      ? t("item.writeSet.progress", { done: decided, count: writes.length })
      : t("item.approvalStatus");
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      className="fdy-pending-item-connector-write"
      heading={
        <PendingCardHeader
          titleId={titleId}
          title={title}
          rowHeader={rowHeader}
          sourceLine={sourceLine}
          status={
            <Badge dot={false} size="xs" tone={allDecided ? "neutral" : "warn"}>
              {status}
            </Badge>
          }
        />
      }
      data-source={first.source}
      data-decided={decided}
      data-state={allDecided ? "done" : "open"}
      data-writes={writes.length}
      icon={
        <IconBox
          aria-hidden="true"
          className={allDecided ? "opacity-60" : undefined}
          size="chat"
          tone={allDecided ? "muted" : "warn"}
        >
          <MessagesSquare size={15} />
        </IconBox>
      }
    >
      <PendingCardBody
        rowHeader={rowHeader}
        actions={
          waiting.length > 1 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Button
                disabled={busy}
                onClick={() => void decisions.decide(waiting, true)}
                size="sm"
                variant="primary"
              >
                {t("item.writeSet.allowAll", { count: waiting.length })}
              </Button>
              <Button
                disabled={busy}
                onClick={() => void decisions.decide(waiting, false)}
                size="sm"
                variant="ghost"
              >
                {t("item.writeSet.declineAll")}
              </Button>
            </div>
          ) : null
        }
        meta={
          <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
            <span className="text-ink-muted">{views[0]!.from}</span>
            {expiresAt ? (
              <time dateTime={expiresAt}>
                {expiresIn
                  ? t("item.connectorWrite.expires", { when: expiresIn })
                  : t("item.connectorWrite.expired", {
                      when: compactWhen(expiresAt),
                    })}
              </time>
            ) : null}
            {noticeText ? (
              <span className="fdy-pending-item-card-sent">{noticeText}</span>
            ) : null}
          </MetaLine>
        }
      >
        <ol
          aria-label={title}
          className="grid min-w-0 divide-y divide-line-soft border-y border-line-soft"
        >
          {writes.map((write, index) => {
            const outcome = outcomes[index];
            const error = decisions.errors[write.id];
            return (
              <li
                className="grid min-w-0 gap-1.5 py-2.5"
                data-write-id={write.id}
                key={write.id}
              >
                <strong className="line-clamp-2 min-w-0 text-sm leading-snug font-[650] text-ink wrap-anywhere">
                  {rowTitles[index]}
                </strong>
                {rowLines[index] ? (
                  <p
                    className="min-w-0 truncate text-xs leading-snug text-ink-muted"
                    title={rowLines[index]}
                  >
                    {rowLines[index]}
                  </p>
                ) : null}
                {!sameDetails && details[index] ? (
                  <RequestDetails text={details[index]} />
                ) : null}
                {outcome ? (
                  <WriteOutcome outcome={outcome} />
                ) : (
                  <PendingApprovalActions
                    actions={[
                      {
                        key: "allow",
                        label: t("item.connectorWrite.allow"),
                        positive: true,
                      },
                      {
                        key: "decline",
                        label: t("item.connectorWrite.decline"),
                      },
                    ]}
                    busy={busy}
                    onAction={(key) =>
                      void decisions.decide([write], key === "allow")
                    }
                    sendingKey={
                      decisions.busy.has(write.id) ? "allow" : undefined
                    }
                  />
                )}
                {error ? (
                  <p className="text-xs text-error" role="alert">
                    {t("item.connectorWrite.failed", { error })}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
        {sameDetails ? (
          <RequestDetails
            label={t("item.writeSet.sharedDetails", { count: writes.length })}
            text={details[0]!}
          />
        ) : null}
      </PendingCardBody>
    </PendingCardFrame>
  );
}

function RequestDetails({ label, text }: { label?: string; text: string }) {
  const { t } = useTranslation("pending");
  return (
    <Disclosure className="fdy-connector-write-body">
      <DisclosureSummary>
        {label ?? t("item.connectorWrite.bodyDetails")}
      </DisclosureSummary>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere text-2xs text-ink-muted">
        {text}
      </pre>
    </Disclosure>
  );
}
