import { useState } from "react";
import { AlertCircle, Clock, Send } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentItem,
  PersonalAgentItemHelper,
  PersonalAgentItemHolder,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";
import {
  cancelPendingPersonalAgentOperation,
  retryFailedPersonalAgentOperation,
} from "../../api";
import { Button } from "../../components/ui/button";
import { ButtonRow } from "../../components/ui/button-row";
import { FieldHint } from "../../components/ui/field";
import { serverErrorText } from "../../lib/errors";
import { compactModelLabel } from "../../components/agent-runtime/agent-runtime-labels";
import { CompactTime } from "../../components/ui/compact-time";
import {
  ContextLinkRow,
  ContextList,
  ContextRowIcon,
  ContextStaticRow,
} from "../../components/ui/context-card";
import { effortLabel } from "../../lib/agent-effort";
import { cn } from "../../lib/cn";
import {
  chatHref,
  navigateToChat,
  openAppHref,
} from "../../lib/in-app-navigation";
import { clockTime, fullWhen } from "../../lib/time-format";
import type { OpenTrackedChat } from "./item-deliverable-presentation";
import {
  holderStatus,
  operationReasonKey,
  operationWaitMinutes,
  sessionStatus,
} from "./item-activity";
import { ActivityMark } from "./items-marks";

export function itemSessions(
  item: PersonalAgentItem,
): PersonalAgentItemHelper[] {
  const holder = item.status === "open" ? item.holderSessionId : undefined;
  const helpers = item.helpers
    .filter(({ sessionId }) => sessionId !== holder)
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  if (!holder) return helpers;
  return [
    item.helpers.find(({ sessionId }) => sessionId === holder) ?? {
      sessionId: holder,
      status: "",
      readOnly: false,
    },
    ...helpers,
  ];
}

/** Since when the item's activity is its holder's (a run, a failure). */
export function holderSince(item: PersonalAgentItem): string | undefined {
  const activity = item.activity;
  return activity?.sessionId && activity.sessionId === item.holderSessionId
    ? activity.since
    : undefined;
}

export function ItemSessions({
  helpers,
  holder,
  holderSince,
  holderSessionId,
  onOpenTrackedChat,
  dispatch,
  assistantId,
  onChanged,
}: {
  helpers: PersonalAgentItem["helpers"];
  /** The holder's session as the item read it (status, model). */
  holder?: PersonalAgentItemHolder;
  /** Since when the item's activity holds, for the holder's row. */
  holderSince?: string;
  holderSessionId?: string;
  onOpenTrackedChat?: OpenTrackedChat;
  /** The step the item's activity speaks of (activityOperation), shown first. */
  dispatch?: PersonalAgentOperationSummary;
  assistantId?: string;
  /** After cancelling or retrying the step: the item and its runs read again. */
  onChanged?: () => Promise<void>;
}) {
  return (
    <ContextList className="gap-0">
      {dispatch ? (
        <ItemDispatchRow
          assistantId={assistantId}
          dispatch={dispatch}
          key={dispatch.id}
          onChanged={onChanged}
        />
      ) : null}
      {helpers.map((helper) => (
        <ItemSessionRow
          following={helper.sessionId === holderSessionId}
          helper={helper}
          holder={holder?.sessionId === helper.sessionId ? holder : undefined}
          holderSince={holderSince}
          key={helper.sessionId}
          onOpenTrackedChat={onOpenTrackedChat}
        />
      ))}
    </ContextList>
  );
}

function ItemSessionRow({
  following,
  helper,
  holder,
  holderSince,
  onOpenTrackedChat,
}: {
  following: boolean;
  helper: PersonalAgentItemHelper;
  holder?: PersonalAgentItemHolder;
  holderSince?: string;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const { sessionId } = helper;
  // What the row says comes with the item (its helpers, its holder): the
  // item is read again when one of those sessions starts or ends.
  const sessionTitle = helper.title;
  const title = following
    ? t("items.detail.followingSession")
    : helper.title || t("items.helper.unnamed");
  // One status table for every row (item-activity.ts); the holder's row
  // reads the holder as the item gives it, a failed last turn included.
  const status =
    following && holder
      ? holderStatus(holder)
      : sessionStatus(helper.status || holder?.status);
  const statusText = status.labelKey
    ? t(status.labelKey as never)
    : helper.status || holder?.status || "";
  const modelId = helper.model || holder?.model;
  const effort = helper.effort || holder?.effort;
  const model = [
    modelId ? compactModelLabel(undefined, modelId) : "",
    effort ? effortLabel(effort) : "",
  ]
    .filter(Boolean)
    .join(" ");
  const meta = [statusText, model].filter(Boolean).join(" · ");
  const time = (following ? holderSince : helper.endedAt) ?? helper.startedAt;
  const holderTime = following ? clockTime(time) : "";
  const exactTime = fullWhen(time);
  const workspaceId = helper.workspaceId;
  const className = "min-h-7 gap-1.5 px-0 py-0.5";
  const content = (
    <>
      <ActivityMark bare mark={status.mark} tone={status.tone} />
      <span className="min-w-0 truncate text-sm text-ink">{title}</span>
      {meta || time ? (
        <span
          className={cn(
            "ms-auto text-end text-xs text-ink-faint",
            following
              ? "shrink-0 whitespace-nowrap"
              : "min-w-0 max-w-3/5 truncate",
            status.kind === "failed" && "text-error-text",
          )}
          data-session-status={status.kind}
        >
          {meta}
          {meta && (following ? holderTime : time) ? " · " : null}
          {following ? (
            holderTime && (
              <time className="tabular-nums" dateTime={time} title={exactTime}>
                {holderTime}
              </time>
            )
          ) : (
            <CompactTime at={time} />
          )}
        </span>
      ) : null}
    </>
  );
  const tooltip = [following ? sessionTitle || title : title, meta, exactTime]
    .filter(Boolean)
    .join(" · ");
  // A holder that is no helper names no workspace: the chat route finds
  // its session wherever it runs.
  const href = chatHref(sessionId, workspaceId);
  const opensTracked = helper.personTracked && onOpenTrackedChat;
  return (
    <ContextLinkRow
      className={className}
      href={href}
      rel="noopener"
      target={opensTracked || following ? undefined : "_blank"}
      title={tooltip}
      onClick={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        if (opensTracked) {
          event.preventDefault();
          opensTracked(sessionId, event.currentTarget);
        } else if (following && openAppHref(href)) {
          event.preventDefault();
        }
      }}
    >
      {content}
    </ContextLinkRow>
  );
}

/**
 * A dispatched step no session took yet: being sent, held up (with its
 * reason, wait and the conversation it waits on), failed or cancelled; the
 * person can cancel a step not sent yet or retry a failed one.
 */
function ItemDispatchRow({
  assistantId,
  dispatch,
  onChanged,
}: {
  assistantId?: string;
  dispatch: PersonalAgentOperationSummary;
  onChanged?: () => Promise<void>;
}) {
  const { t } = useTranslation("personalAgent");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failed = dispatch.status === "failed" || dispatch.status === "unknown";
  const retryable = dispatch.status === "failed";
  const cancelled = dispatch.status === "cancelled";
  const held = dispatch.status === "waiting";
  const cancellable = dispatch.status === "pending" || held;
  const reasonKey = operationReasonKey(dispatch.reason);
  const reason = dispatch.reason
    ? reasonKey
      ? t(reasonKey as never)
      : dispatch.reason
    : "";
  const minutes = operationWaitMinutes(dispatch);
  const waited =
    held && minutes !== undefined && dispatch.attempts
      ? t("planning.dispatchRow.waited", {
          minutes,
          attempts: dispatch.attempts,
        })
      : "";
  const state = t(`planning.operation.${dispatch.status}` as never);
  const act = (change: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    void change()
      .then(
        () => onChanged?.(),
        (e: unknown) => {
          setError(serverErrorText(e));
          // A refused change (say, a revision the server moved on from)
          // reads the step again, so pressing once more acts on its latest.
          return onChanged?.();
        },
      )
      .catch((e: unknown) => setError(serverErrorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="grid min-w-0 gap-1 py-1" data-operation={dispatch.id}>
      <ContextStaticRow
        className="min-h-7 gap-1.5 px-0 py-0.5"
        title={[dispatch.stepKey, state, reason].filter(Boolean).join(" · ")}
      >
        <ContextRowIcon
          bare
          tone={failed ? "error" : held || cancelled ? "warn" : "muted"}
        >
          {failed || cancelled ? (
            <AlertCircle size={15} aria-hidden="true" />
          ) : held ? (
            <Clock size={15} aria-hidden="true" />
          ) : (
            <Send size={15} aria-hidden="true" />
          )}
        </ContextRowIcon>
        <span className="min-w-0 truncate text-sm text-ink">
          {t("planning.dispatchRow.title", { step: dispatch.stepKey })}
        </span>
        <span className="ms-auto shrink-0 text-xs whitespace-nowrap text-ink-faint">
          {[state, waited].filter(Boolean).join(" · ")}
        </span>
      </ContextStaticRow>
      {reason ? (
        <FieldHint className="mt-0 ps-5.5" tone={failed ? "error" : "muted"}>
          {reason}
        </FieldHint>
      ) : null}
      {dispatch.conflictSessionId || cancellable || retryable ? (
        <ButtonRow className="ps-5.5">
          {dispatch.conflictSessionId ? (
            <Button
              size="compact"
              variant="link"
              onClick={() =>
                navigateToChat(
                  dispatch.conflictSessionId!,
                  dispatch.workspaceId,
                )
              }
            >
              {t("planning.dispatchRow.conflict")}
            </Button>
          ) : null}
          {cancellable ? (
            <Button
              busy={busy}
              size="compact"
              onClick={() =>
                act(() =>
                  cancelPendingPersonalAgentOperation(
                    assistantId,
                    dispatch.id,
                    dispatch.revision,
                  ),
                )
              }
            >
              {t("planning.dispatchRow.cancel")}
            </Button>
          ) : null}
          {retryable ? (
            <Button
              busy={busy}
              size="compact"
              onClick={() =>
                act(() =>
                  retryFailedPersonalAgentOperation(
                    assistantId,
                    dispatch.id,
                    dispatch.revision,
                  ),
                )
              }
            >
              {t("planning.dispatchRow.retry")}
            </Button>
          ) : null}
        </ButtonRow>
      ) : null}
      {error ? (
        <FieldHint className="mt-0 ps-5.5" role="alert" tone="error">
          {error}
        </FieldHint>
      ) : null}
    </div>
  );
}
