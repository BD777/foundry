import { useEffect, useState } from "react";
import { AlertCircle, Bot, Clock, Send } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  AgentSession,
  PersonalAgentItem,
  PersonalAgentItemHelper,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";
import {
  cancelPendingPersonalAgentOperation,
  getAgentSessionSummary,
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
import { AssistantMark, ClosedMark, helperStatusLabel } from "./items-marks";
import { operationReasonKey, operationWaitMinutes } from "./items-model";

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

export function ItemSessions({
  helpers,
  holderSessionId,
  onOpenTrackedChat,
  dispatch,
  assistantId,
  onChanged,
}: {
  helpers: PersonalAgentItem["helpers"];
  holderSessionId?: string;
  onOpenTrackedChat?: OpenTrackedChat;
  /** The item's step no session took yet (itemDispatch), shown first. */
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
  onOpenTrackedChat,
}: {
  following: boolean;
  helper: PersonalAgentItemHelper;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const { sessionId } = helper;
  const [session, setSession] = useState<AgentSession>();
  useEffect(() => {
    const controller = new AbortController();
    void getAgentSessionSummary(sessionId, { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setSession(result);
      },
      () => {},
    );
    return () => controller.abort();
  }, [sessionId]);

  const sessionTitle = session?.title || helper.title;
  const title = following
    ? t("items.detail.followingSession")
    : helper.title || sessionTitle || t("items.helper.unnamed");
  const sessionState = session?.status;
  const status =
    helper.status ||
    (sessionState === "completed"
      ? "done"
      : sessionState === "canceled"
        ? "cancelled"
        : sessionState) ||
    "";
  const effort =
    session?.claudeEffort ??
    session?.codexReasoningEffort ??
    session?.antigravityEffort;
  const model = [
    session?.model ? compactModelLabel(undefined, session.model) : "",
    effort ? effortLabel(effort) : "",
  ]
    .filter(Boolean)
    .join(" ");
  const meta = [
    following
      ? t(
          (sessionState ?? helper.status) === "running"
            ? "items.detail.holderRunning"
            : "items.detail.holderIdle",
        )
      : helperStatusLabel(status, t),
    model,
  ]
    .filter(Boolean)
    .join(" · ");
  const time =
    (following ? session?.activityAt : helper.endedAt) ??
    helper.startedAt ??
    session?.activityAt;
  const holderTime = following ? clockTime(time) : "";
  const exactTime = fullWhen(time);
  const workspaceId = helper.workspaceId || session?.workspaceId;
  const className = "min-h-7 gap-1.5 px-0 py-0.5";
  const content = (
    <>
      {following ? (
        <ContextRowIcon bare>
          <Bot size={15} aria-hidden="true" className="text-info-text" />
        </ContextRowIcon>
      ) : (
        <HelperMark status={status} />
      )}
      <span className="min-w-0 truncate text-sm text-ink">{title}</span>
      {meta || time ? (
        <span
          className={cn(
            "ms-auto text-end text-xs text-ink-faint",
            following
              ? "shrink-0 whitespace-nowrap"
              : "min-w-0 max-w-3/5 truncate",
          )}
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
  if (!workspaceId && following && !helper.status)
    return (
      <ContextStaticRow className={className} title={tooltip}>
        {content}
      </ContextStaticRow>
    );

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
 * reason, wait and the conversation it waits on) or failed; the person can
 * cancel a step not sent yet or retry a failed one.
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
  const failed = dispatch.status === "failed";
  const held = dispatch.status === "waiting";
  const cancellable = dispatch.status === "pending" || held;
  const reasonKey = operationReasonKey(dispatch.reason);
  const reason = dispatch.reason
    ? reasonKey
      ? t(`planning.reasons.${reasonKey}` as never)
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
        <ContextRowIcon bare tone={failed ? "error" : held ? "warn" : "muted"}>
          {failed ? (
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
      {dispatch.conflictSessionId || cancellable || failed ? (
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
          {failed ? (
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

function HelperMark({ status }: { status: string }) {
  switch (status) {
    case "done":
    case "cancelled":
      return <ClosedMark bare done={status === "done"} />;
    case "asking":
    case "queued":
    case "running":
      return <AssistantMark bare state={status} />;
    case "failed":
      return (
        <ContextRowIcon bare tone="error">
          <AlertCircle size={15} aria-hidden="true" />
        </ContextRowIcon>
      );
    default:
      return (
        <ContextRowIcon bare tone="muted">
          <Clock size={15} aria-hidden="true" />
        </ContextRowIcon>
      );
  }
}
