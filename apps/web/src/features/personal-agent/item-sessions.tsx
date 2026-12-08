import { useEffect, useState } from "react";
import { AlertCircle, Bot, Clock } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  AgentSession,
  PersonalAgentItem,
  PersonalAgentItemHelper,
} from "@bd777/foundry-protocol";
import { getAgentSessionSummary } from "../../api";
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
import { chatHref, openAppHref } from "../../lib/in-app-navigation";
import { clockTime, fullWhen } from "../../lib/time-format";
import type { OpenTrackedChat } from "./item-deliverable-presentation";
import { AssistantMark, ClosedMark, helperStatusLabel } from "./items-marks";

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
}: {
  helpers: PersonalAgentItem["helpers"];
  holderSessionId?: string;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  return (
    <ContextList className="gap-0">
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
