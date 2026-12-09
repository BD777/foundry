import type { TFunction } from "i18next";
import { connectorWriteTitle } from "../../lib/pending-display";
import { useEffect, useRef, useState } from "react";
import type { PendingItem, PendingWriteOutcome } from "../../api";
import type { PendingItems } from "./use-pending-items";

/** The parts of one connector write the cards show, in the person's words. */
export interface ConnectorWriteView {
  /** What the write does: the session's sentence, else the operation, else a question. */
  title: string;
  account: string;
  operation: string;
  target: string;
  /** The target is only "this connector account": it says nothing more than the account. */
  targetIsAccount: boolean;
  targetUrl?: URL;
  from: string;
  requestDetails?: string;
}

export function connectorWriteView(
  item: PendingItem,
  t: TFunction<"pending">,
): ConnectorWriteView {
  const detail = item.connectorWrite;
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
  return {
    title: connectorWriteTitle(detail, t),
    account,
    operation,
    target,
    targetIsAccount: !targetName && !detail?.targetId && !targetUrl,
    targetUrl,
    from,
    requestDetails: detail?.body || detail?.preview?.join("\n") || undefined,
  };
}

/**
 * What became of a write the person answered: just now on this page
 * (`decidedHere`), or when it was closed, if the person decided it.
 */
export function connectorWriteOutcome(
  item: Pick<
    PendingItem,
    "state" | "answer" | "answerReason" | "answeredBy" | "decidedHere"
  >,
): PendingWriteOutcome | undefined {
  if (item.decidedHere) return item.decidedHere;
  if (item.state === "open" || item.answeredBy === "assistant")
    return undefined;
  const status = item.answer;
  if (
    status !== "applied" &&
    status !== "failed" &&
    status !== "declined" &&
    status !== "accepted"
  )
    return undefined;
  return { status, error: item.answerReason || undefined };
}

export function connectorWriteOutcomeText(
  outcome: PendingWriteOutcome,
  t: TFunction<"pending">,
): string {
  if (outcome.status === "failed")
    return outcome.error
      ? t("item.connectorWrite.outcome.failed", { error: outcome.error })
      : t("item.connectorWrite.outcome.failedNoReason");
  return t(`item.connectorWrite.outcome.${outcome.status}`);
}

/** The request line without the gateway's address: "PATCH subscriptions/6837957460". */
export function connectorWriteShortOperation(
  item: PendingItem,
  view: ConnectorWriteView,
): string {
  return item.connectorWrite?.operationNamed
    ? view.operation
    : view.operation.replace(
        /^(\S+) \/api\/connectors\/[^/]+\/gateway\/(?:v\d+\/)?/,
        "$1 ",
      );
}

/**
 * The one muted line under a write's title: what it does and to which
 * object, so the person sees which one it is without opening the details.
 * "PATCH subscriptions/6837957460 · Team key". `withOperation` is false when
 * the title already is the operation.
 */
export function connectorWriteRowLine(
  item: PendingItem,
  view: ConnectorWriteView,
  withOperation: boolean,
): string {
  return [
    withOperation ? connectorWriteShortOperation(item, view) : "",
    view.targetIsAccount ? "" : view.target,
    view.account,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Whether a failed write's outcome needs longer on screen than a sent one. */
const outcomeLingerMs = 6_000;
const failureLingerMs = 30_000;

/**
 * Answers connector writes from a card. Each write is answered on its own,
 * one after the other; one failing does not stop the others. The page marks
 * each answered write with its outcome and keeps it on the card, across
 * reads. Once every write of the card is answered, a few seconds later
 * (longer after a failure) or when the card goes, they are released and the
 * list is read again, so the person can read what became of every write.
 */
export function useWriteDecisions(
  pending: Pick<PendingItems, "decide" | "refresh" | "release">,
  writes: readonly PendingItem[],
) {
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const latest = useRef({ pending, writes });
  latest.current = { pending, writes };
  const timer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const failed = useRef(false);

  const finish = () => {
    const { pending: api, writes: shown } = latest.current;
    if (!dirty.current || !shown.every((write) => write.decidedHere)) return;
    dirty.current = false;
    api.release(shown.map((write) => write.id));
    api.refresh();
  };
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      finish();
    },
    [],
  );

  const decide = async (items: readonly PendingItem[], allow: boolean) => {
    const ids = items.map((item) => item.id);
    setBusy((current) => new Set([...current, ...ids]));
    setErrors((current) => ({
      ...current,
      ...Object.fromEntries(ids.map((id) => [id, undefined])),
    }));
    for (const item of items) {
      try {
        const outcome = await latest.current.pending.decide(item, allow);
        dirty.current = true;
        failed.current ||= outcome.status === "failed";
      } catch (reason) {
        setErrors((current) => ({
          ...current,
          [item.id]: reason instanceof Error ? reason.message : String(reason),
        }));
      } finally {
        setBusy((current) => {
          const next = new Set(current);
          next.delete(item.id);
          return next;
        });
      }
    }
    if (dirty.current) {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(
        finish,
        failed.current ? failureLingerMs : outcomeLingerMs,
      );
    }
  };
  return { errors, busy, decide };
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
