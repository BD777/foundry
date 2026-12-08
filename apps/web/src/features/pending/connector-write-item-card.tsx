import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessagesSquare } from "lucide-react";
import type { PendingItem } from "../../api";
import { Badge } from "../../components/ui/badge";
import { QuestionProse } from "../../components/conversation/question-fields";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { compactCountdown, compactWhen, fullWhen } from "../../lib/time-format";
import {
  pendingNoticeText,
  pendingResolved,
  pendingStatusKey,
} from "./pending-model";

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
  pending: Pick<PendingItems, "decide">;
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const [busy, setBusy] = useState<"" | "decide">("");
  const [error, setError] = useState("");
  const resolved = pendingResolved(item);
  const detail = item.connectorWrite;
  const noticeText = pendingNoticeText(item, t);
  const account = detail?.accountName || detail?.targetType || "";
  // What-you-see-is-what-you-get: the name Foundry resolved when the
  // proposal was made, else the id said to be unknown. Never a bare id.
  const targetName = detail?.targetName?.trim() ?? "";
  let target = targetName;
  if (detail?.targetType === "conversation" || detail?.targetType === "message")
    target =
      targetName ||
      t("item.connectorWrite.unknownConversation", { id: detail.targetId });
  else if (detail?.targetId)
    target =
      targetName ||
      t("item.connectorWrite.unknownTarget", {
        type: detail.targetType,
        id: detail.targetId,
      });
  else if (!targetName) target = t("item.connectorWrite.targetAccount");
  const conversationKind = detail?.conversationKind;
  const kind =
    conversationKind === "self" ||
    conversationKind === "direct" ||
    conversationKind === "group"
      ? t(`item.connectorWrite.originChannelKind.${conversationKind}`)
      : t("item.connectorWrite.originChannelKind.other");
  const from = detail?.channelName
    ? t("item.connectorWrite.originChannel", {
        channel: detail.channelName,
        kind,
      })
    : detail?.fromHelper
      ? t("item.connectorWrite.originHelper")
      : t("item.connectorWrite.originWeb");
  const action = detail?.action ?? (detail?.text ? "message" : "write");
  const operation =
    detail?.operation || t(`item.connectorWrite.action.${action}`);
  const targetUrl = writeTargetUrl(detail?.body, detail?.preview);
  if (targetUrl && !targetName) {
    const [section, ...parts] = targetUrl.pathname.split("/").filter(Boolean);
    const suffix = parts.at(-1);
    target = [
      targetUrl.hostname,
      section,
      suffix && (suffix.length > 8 ? `…${suffix.slice(-8)}` : suffix),
    ]
      .filter(Boolean)
      .join("/");
  }
  const requestDetails = detail?.body || detail?.preview?.join("\n");
  const shownAt = resolved
    ? item.resolvedAt
    : (detail?.expiresAt ?? item.createdAt);
  const expiresIn = detail?.expiresAt
    ? compactCountdown(Date.parse(detail.expiresAt) - Date.now())
    : undefined;
  const decide = async (allow: boolean) => {
    if (busy) return;
    setBusy("decide");
    setError("");
    try {
      await pending.decide(item, allow);
    } catch (reason) {
      setError(
        t("item.connectorWrite.failed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    } finally {
      setBusy("");
    }
  };
  const heading = (
    <PendingCardHeader
      titleId={titleId}
      title={t("item.connectorWrite.title")}
      rowHeader={rowHeader}
      sourceLine={sourceLine}
      status={
        <Badge dot={false} size="xs" tone={resolved ? "neutral" : "warn"}>
          {t(resolved ? pendingStatusKey(item) : "item.approvalStatus")}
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
                busy={Boolean(busy)}
                onAction={(key) => void decide(key === "allow")}
                sendingKey={busy === "decide" ? "allow" : undefined}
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
                    state: t(`state.${item.state}`),
                    when: compactWhen(item.resolvedAt || item.updatedAt),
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
        {error ? (
          <p className="text-xs text-error" role="alert">
            {error}
          </p>
        ) : null}
      </PendingCardBody>
    </PendingCardFrame>
  );
}

function writeTargetUrl(
  body: string | undefined,
  preview: readonly string[] | undefined,
) {
  let value: unknown;
  if (body) {
    try {
      value = JSON.parse(body)?.url;
    } catch {
      // The server may clip the retained request body.
    }
  }
  if (typeof value !== "string")
    value = preview
      ?.find((line) => line.startsWith("url: "))
      ?.slice("url: ".length);
  if (typeof value !== "string" || value.endsWith("…")) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

function WriteFact({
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
