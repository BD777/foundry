import { useAssistantSkillPicker } from "./use-assistant-skill-picker";
import { useStableMessages } from "../../components/conversation/stable-messages";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import type {
  ChatAttachment,
  DeviceProjection,
  PersonalAgent,
  PersonalAgentInboxEntry,
  PersonalAgentItem,
  PersonalAgentItemDetail,
  PersonalAgentProposal,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { ApiError } from "../../api";
import { Conversation } from "../../components/conversation/conversation";
import { ChatTranscriptHistory } from "../../components/conversation/transcript-history";
import { conversationStoragePrefixes } from "../../components/conversation/conversation-storage";
import { useChatAttachments } from "../../components/conversation/use-chat-attachments";
import type { ChatMessageItem } from "../../components/conversation/conversation-types";
import { hasComposerWorkspace } from "../../components/conversation/conversation-types";
import type { SlashSuggestion } from "../../components/ui/slash-menu";
import { isTrackedChatNotice } from "../../components/conversation/turn-source";
import { assistantMessageHref, chatHref } from "../../lib/in-app-navigation";
import { clockTime, fullWhen } from "../../lib/time-format";
import { AppLink } from "../../components/ui/app-link";
import type { ConversationAnnotation } from "../../components/conversation/annotations";
import {
  viewHandoff,
  type TurnHandoff,
  type TurnHandoffView,
} from "../../components/conversation/turn-handoffs";
import { Alert } from "../../components/ui/alert";
import { Button, buttonVariants } from "../../components/ui/button";
import { EmptyState } from "../../components/ui/empty-state";
import { Skeleton } from "../../components/ui/loading";
import type { ToastTone } from "../../components/ui/toast";
import {
  assistantActivity,
  type AssistantLine,
  placeByTime,
  waitingReasonKey,
  withoutRetiredUpkeepTurns,
} from "./assistant-model";
import { contextStartOf } from "./conversation-breaks";
import { deliverableCount, itemConclusionHeadline } from "./items-model";
import { activityLabel } from "./items-marks";
import { ProposalCard } from "./proposal-card";
import { ItemReportMessage, type ItemReportView } from "./item-report-message";
import { afterTurnAt, foldFactTurns, spokenTurns } from "./item-reports";
import { pathForAppRoute } from "../../lib/routes";
import { ItemWorkLog } from "./item-work-log";
import type { useAssistantConversation } from "./use-assistant-conversation";
import {
  AssistantDirectChat,
  type OpenStartedChat,
  type PickedWorkspace,
} from "./assistant-direct-chat";

/**
 * What the home says after a turn that ended without an answer (DEV-267):
 * a stop by the person stays quiet, a Foundry run limit says why, and a
 * failure carries its reason.
 */
function endedTurnText(
  ended: NonNullable<AssistantLine["ended"]>,
  t: TFunction<"personalAgent">,
): string {
  if (ended.status === "failed") {
    const reason = ended.reason?.split("\n")[0]?.trim() ?? "";
    return reason
      ? t("conversation.turnUnfinished", { reason })
      : t("conversation.turnUnfinishedNoReason");
  }
  // A stop by the person or the stop switch records why it stopped; the
  // line stays quiet either way.
  return t("conversation.turnStopped");
}

/** Why a retry was refused, in the person's words (DEV-254's codes). */
function retryFailureText(
  reason: unknown,
  t: TFunction<"personalAgent">,
): string {
  const code = reason instanceof ApiError ? reason.code : undefined;
  if (code === "inbox_retry_not_settled")
    return t("conversation.retryNotSettled");
  if (code === "inbox_retry_changed") return t("conversation.retryChanged");
  return t("conversation.retryFailed");
}

type ProposalActions = {
  proposals: PersonalAgentProposal[];
  onAnswer: (proposal: PersonalAgentProposal, accept: boolean) => Promise<void>;
};

const noProposals: PersonalAgentProposal[] = [];
const noMessages: ChatMessageItem[] = [];
const noReports: ItemReportView[] = [];

/**
 * The items each of the person's messages started (DEV-414): an item records
 * the session and input of its source message, so a message names the items
 * that came from it. The open item's own source is not repeated on it.
 */
export function trackedItemsByMessage(
  items: readonly PersonalAgentItem[],
  openItemId: string | undefined,
  t: TFunction<"personalAgent">,
): Map<string, TurnHandoffView[]> {
  const byMessage = new Map<string, TurnHandoffView[]>();
  for (const item of items) {
    if (item.id === openItemId || !item.sourceSessionId || !item.sourceInputId)
      continue;
    const key = `${item.sourceSessionId}:${item.sourceInputId}`;
    if (byMessage.get(key)?.some((row) => row.itemId === item.id)) continue;
    // The same words the item's row and header show (item-activity.ts).
    const statusText = item.status ? activityLabel(item, t) : undefined;
    const itemSummary =
      item.status === "done"
        ? itemConclusionHeadline(item) || undefined
        : undefined;
    // The item's own state, as a live card shows it (PA-36): the next step
    // its conversation wrote, deliverables and what waits on the person.
    const nextAction =
      item.status === "open" ? item.plan?.nextAction?.trim() : undefined;
    const deliverables = deliverableCount(item);
    const waiting = item.needsYou?.length ?? 0;
    byMessage.set(key, [
      ...(byMessage.get(key) ?? []),
      {
        id: `tracked-item:${item.id}`,
        kind: "tracked_item",
        itemId: item.id,
        itemTitle: item.text,
        ...(statusText ? { statusText } : {}),
        ...(itemSummary ? { itemSummary } : {}),
        ...(nextAction ? { itemProgress: nextAction } : {}),
        ...(deliverables?.total
          ? {
              itemDeliverables: {
                delivered: deliverables.delivered,
                total: deliverables.total,
              },
            }
          : {}),
        ...(waiting ? { itemWaiting: waiting } : {}),
        ...(item.activity?.tier ? { itemTier: item.activity.tier } : {}),
      },
    ]);
  }
  return byMessage;
}

/** The row that says an item came from a message on the Assistant home. */
const homeSourceId = "item-home-source";

/**
 * The first row of an item's conversation when the item came from a message
 * on the Assistant home (DEV-414): when it was sent, and a link to it there.
 */
export function homeSourceRow(
  assistantId: string,
  homeMessage: NonNullable<PersonalAgentItemDetail["homeMessage"]>,
): ChatMessageItem {
  return {
    id: homeSourceId,
    role: "bot",
    kind: "boundary",
    text: (
      <span title={fullWhen(homeMessage.sentAt)}>
        <Trans
          components={{
            when: <span className="whitespace-nowrap" />,
            home: (
              <AppLink
                className={buttonVariants({ size: "inline", variant: "link" })}
                href={assistantMessageHref(
                  assistantId,
                  `${homeMessage.sessionId}:${homeMessage.inputId}`,
                )}
              />
            ),
          }}
          i18nKey="items.chat.homeSource"
          ns="personalAgent"
          values={{ time: clockTime(homeMessage.sentAt, { date: "short" }) }}
        />
      </span>
    ),
  };
}

/** The source row when it is all an item's conversation holds. */
export function loneHomeSource(
  messages: readonly ChatMessageItem[],
): ChatMessageItem | undefined {
  return messages.length === 1 && messages[0]!.id === homeSourceId
    ? messages[0]
    : undefined;
}

/** A message's handoffs and the items it started, or none. */
function withTrackedItems(
  handoffs: TurnHandoffView[] | undefined,
  tracked: TurnHandoffView[] | undefined,
): TurnHandoffView[] | undefined {
  if (!tracked?.length) return handoffs;
  return [...(handoffs ?? []), ...tracked];
}

export function AssistantConversation({
  focusMessageId,
  homeMessage,
  onMessageFocused,
  agent,
  assistantId = agent?.id ?? "",
  answerCommand,
  conversation,
  devices,
  itemId,
  knownItems,
  notify,
  onOpenTrackedChat,
  onOpenStartedChat,
  onReplyToReport,
  proposalActions,
  readOnly,
  reports = noReports,
  turnOutlineHost,
  workspaces,
}: {
  /**
   * The assistant, once read: what a message is sent with (the skills it
   * offers, the project files go to). The transcript does not wait for it.
   */
  agent?: PersonalAgent;
  /** The assistant whose conversation it is; default `agent`'s. */
  assistantId?: string;
  answerCommand?: (text: string) => Promise<boolean>;
  conversation: ReturnType<typeof useAssistantConversation>;
  devices: DeviceProjection[];
  itemId?: string;
  knownItems: PersonalAgentItem[];
  /** In an item's conversation: the Assistant home message it came from. */
  homeMessage?: PersonalAgentItemDetail["homeMessage"];
  focusMessageId?: string;
  onMessageFocused?: () => void;
  notify: (message: string, tone?: ToastTone) => Promise<void>;
  onOpenTrackedChat?: (sessionId: string, trigger: HTMLElement) => void;
  onOpenStartedChat?: OpenStartedChat;
  proposalActions?: ProposalActions;
  readOnly?: boolean;
  /**
   * The reports items made to the person (PA-36), placed by their time: on
   * the home those delivered there, in an item's conversation its own.
   */
  reports?: ItemReportView[];
  /** On the home: sends a reply to a report into its item's conversation. */
  onReplyToReport?: (report: ItemReportView, text: string) => Promise<void>;
  /** Place the transcript outline in a host header. */
  turnOutlineHost?: HTMLElement | null;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  const item = knownItems.find((item) => item.id === itemId);
  const itemHome = item?.homeWorkspaceId;
  const [workspace, setWorkspace] = useState<PickedWorkspace>();
  const pickWorkspace = useCallback((suggestion: SlashSuggestion) => {
    if (suggestion.workspace && suggestion.insertion) {
      setWorkspace({ ...suggestion.workspace, token: suggestion.insertion });
    }
  }, []);
  const checkWorkspaceDraft = useCallback((text: string) => {
    setWorkspace((selected) =>
      selected && hasComposerWorkspace(text, selected.token)
        ? selected
        : undefined,
    );
  }, []);
  const slashPicker = useAssistantSkillPicker(
    agent,
    itemId,
    itemHome,
    !readOnly && (!itemId || Boolean(item)),
    itemId ? undefined : pickWorkspace,
  );
  const proposals = proposalActions?.proposals ?? noProposals;
  const onAnswerProposal = proposalActions?.onAnswer;
  // The same inbox retry as the Needs you item (DEV-267). A ref keeps the
  // transcript's memo from rebuilding whenever the hook returns.
  const retryRef = useRef(conversation.retryInbox);
  retryRef.current = conversation.retryInbox;
  const retrySaved = useCallback(
    async (entry: PersonalAgentInboxEntry) => {
      try {
        await retryRef.current(entry);
      } catch (reason) {
        throw new Error(retryFailureText(reason, t));
      }
    },
    [t],
  );
  // A handoff names a helper the assistant started or messaged: its project
  // list holds that session's title and status, and the item a dispatch works
  // on is named by its words (DEV-250).
  const handoffOf = useCallback(
    (handoff: TurnHandoff) => {
      const sessionsById = new Map(
        conversation.knownSessions.map((session) => [session.id, session]),
      );
      return viewHandoff(handoff, {
        session: (sessionId) => {
          const session = sessionsById.get(sessionId);
          return session
            ? {
                title: session.title,
                workspaceId: session.workspaceId,
                status: session.status,
              }
            : undefined;
        },
        childSession: (parentId, title, workspaceId) => {
          const child = conversation.knownSessions
            .filter(
              (session) =>
                session.parentSessionId === parentId &&
                session.title.trim() === title.trim() &&
                (!workspaceId || session.workspaceId === workspaceId),
            )
            .sort(
              (left, right) =>
                Date.parse(left.startedAt ?? left.lastActivityAt ?? "") -
                Date.parse(right.startedAt ?? right.lastActivityAt ?? ""),
            )
            .at(-1);
          return child
            ? {
                sessionId: child.id,
                title: child.title,
                workspaceId: child.workspaceId,
                status: child.status,
              }
            : undefined;
        },
        workspace: (workspaceId) =>
          workspaces.find((entry) => entry.id === workspaceId)?.name,
        item: (itemId) => knownItems.find((item) => item.id === itemId)?.text,
      });
    },
    [knownItems, conversation.knownSessions, workspaces],
  );
  // Files for the next message, uploaded to the assistant's home workspace
  // and carried into its inbox entry, exactly as a chat's composer does.
  const attachments = useChatAttachments({
    notify,
    workspaceId: agent?.workspaceId ?? "",
  });
  const { reset: resetAttachments } = attachments;
  useEffect(() => {
    resetAttachments();
  }, [assistantId, resetAttachments]);
  async function send(
    text: string,
    queuedAttachments?: ChatAttachment[],
    options?: {
      idempotencyKey?: string;
      annotations?: ConversationAnnotation[];
      workspaceRef?: string;
    },
  ): Promise<true | "replied" | false> {
    if (itemId && conversation.state !== "ready") return false;
    const files = queuedAttachments ?? attachments.attachments;
    if (attachments.uploading) {
      await notify(t("conversation.uploadingWait"));
      return false;
    }
    if (files.length === 0 && (await answerCommand?.(text))) return "replied";
    await conversation.send(
      text,
      options?.idempotencyKey ?? crypto.randomUUID(),
      files,
      options?.annotations,
      options?.workspaceRef,
    );
    if (!queuedAttachments) attachments.removeSent(files);
    return true;
  }

  const messages = useMemo(() => {
    const firstAt = conversation.lines[0]?.at ?? "";
    const shown = proposals.filter(
      (proposal) =>
        proposal.status === "pending" ||
        (firstAt !== "" && proposal.createdAt >= firstAt),
    );
    // Reports take their places once the conversation is read, not ahead
    // of it. One older than the loaded conversation shows once the earlier
    // history it belongs to is loaded; with none left, it leads.
    const moreEarlier = conversation.history.moreEarlier;
    const shownReports = reports.filter(
      (report) =>
        conversation.state === "ready" &&
        (!moreEarlier ||
          firstAt === "" ||
          Date.parse(report.at) >= Date.parse(firstAt)),
    );
    const timed: Array<
      { proposal: PersonalAgentProposal } | { report: ItemReportView }
    > = [
      ...shown.map((proposal) => ({ proposal })),
      ...shownReports.map((report) => ({ report })),
    ];
    const items: ChatMessageItem[] = [];
    if (itemId && homeMessage)
      items.push(homeSourceRow(assistantId, homeMessage));
    const trackedItems = trackedItemsByMessage(knownItems, itemId, t);
    const visibleLines = withoutRetiredUpkeepTurns(conversation.lines);
    // Where each later part of the conversation began, and why (DEV-336).
    const breakBefore = new Map(
      conversation.breaks
        .filter((entry) => entry.nextSessionId)
        .map((entry) => [entry.nextSessionId!, entry]),
    );
    // In an item's conversation, the turns Foundry facts started fold into a
    // work log; what they reported stays out of it in full. A report made in
    // a turn whose reply is shown here (on the home: the home closed the
    // item itself) is said by that reply: a marker under it (PA-36).
    const spoken = spokenTurns(visibleLines, Boolean(itemId));
    const said = (report: ItemReportView) =>
      Boolean(report.turn && spoken.has(report.turn));
    const units = (
      itemId
        ? foldFactTurns(visibleLines)
        : visibleLines.map((line) => ({ line }))
    ).map((unit) => ({
      unit,
      at: "line" in unit ? unit.line.at : unit.worklog[0]?.at,
    }));
    for (const placed of placeByTime(units, timed, (entry) =>
      "proposal" in entry
        ? entry.proposal.createdAt
        : (said(entry.report) &&
            afterTurnAt(visibleLines, entry.report.turn ?? "")) ||
          entry.report.at,
    )) {
      if ("entry" in placed && "report" in placed.entry) {
        const { report } = placed.entry;
        items.push({
          id: `report:${report.id}`,
          role: "bot",
          at: report.at,
          copyText: report.note,
          text: (
            <ItemReportMessage
              compact={said(report)}
              homeHref={
                itemId
                  ? pathForAppRoute({ view: "assistant", assistantId })
                  : undefined
              }
              onReply={itemId ? undefined : onReplyToReport}
              report={report}
              signed={!itemId}
            />
          ),
        });
        continue;
      }
      if ("entry" in placed) {
        if (!onAnswerProposal || !("proposal" in placed.entry)) continue;
        const { proposal } = placed.entry;
        items.push({
          id: `proposal:${proposal.id}`,
          role: "bot",
          at: proposal.createdAt,
          text: (
            <ProposalCard
              onAnswer={(accept) => onAnswerProposal(proposal, accept)}
              proposal={proposal}
            />
          ),
        });
        continue;
      }
      const { unit } = placed.line;
      if ("worklog" in unit) {
        items.push({
          id: `worklog:${unit.worklog[0]!.id}`,
          role: "bot",
          at: unit.worklog.at(-1)?.at,
          text: <ItemWorkLog lines={unit.worklog} />,
        });
        continue;
      }
      const { line } = unit;
      if (line.ended) {
        const ended = line.ended;
        const saved = ended.inputId
          ? conversation.inbox.find((item) => item.inputId === ended.inputId)
          : undefined;
        items.push({
          id: `${line.id}:stopped`,
          role: "bot",
          kind: "stopped",
          text: endedTurnText(ended, t),
          ...(saved ? { onRetry: () => retrySaved(saved) } : {}),
        });
        continue;
      }
      if (line.startsConversation)
        items.push({
          id: `${line.id}:boundary`,
          role: "bot",
          kind: "boundary",
          text: t("conversation.contextStart.title"),
          at: breakBefore.get(line.startsConversation)?.at,
          contextStart: contextStartOf(
            breakBefore.get(line.startsConversation),
            t,
          ),
        });
      const trackedChat = isTrackedChatNotice(line.inputSource)
        ? item?.helpers.find(
            ({ sessionId, personTracked }) =>
              personTracked && sessionId === line.inputSource?.sessionId,
          )
        : undefined;
      const trackedLink =
        trackedChat ??
        line.inputSource?.notices?.find(
          (notice) => isTrackedChatNotice(line.inputSource) && notice.sessionId,
        );
      items.push({
        id: line.id,
        clientId: line.clientId,
        role: line.role === "person" ? "user" : "bot",
        text: line.text,
        annotations: line.annotations,
        attachments: line.attachments,
        copyText: line.text,
        at: line.at,
        streaming: line.streaming,
        handoffs: withTrackedItems(
          line.handoffs?.map(handoffOf),
          line.role === "person" ? trackedItems.get(line.id) : undefined,
        ),
        inputSource: line.inputSource,
        onOpenNoticeSession: onOpenTrackedChat,
        ...(trackedLink?.title && trackedLink.sessionId
          ? {
              trackedChat: {
                title: trackedLink.title,
                href: chatHref(trackedLink.sessionId, trackedLink.workspaceId),
                onOpen:
                  trackedChat && onOpenTrackedChat
                    ? (trigger: HTMLElement) =>
                        onOpenTrackedChat(trackedChat.sessionId, trigger)
                    : undefined,
              },
            }
          : {}),
      });
    }
    const last = conversation.lines[conversation.lines.length - 1];
    if (conversation.pendingBreak)
      items.push({
        id: `assistant-pending-break:${conversation.pendingBreak.sessionId}`,
        role: "bot",
        kind: "boundary",
        text: t("conversation.contextStart.pendingTitle"),
        contextStart: contextStartOf(
          { ...conversation.pendingBreak, at: undefined },
          t,
        ),
      });
    if (conversation.waitingInbox.length) {
      const reason = conversation.waitingInbox[0]?.waitingReason;
      items.push({
        id: "assistant-inbox-receipt",
        role: "bot",
        kind: "waiting",
        text: t("inbox.received", { count: conversation.waitingInbox.length }),
        title: t(waitingReasonKey(reason)),
      });
    }
    const activity = assistantActivity(
      conversation.latestSession,
      devices,
      Boolean(last?.streaming),
    );
    if (activity && activity !== "working")
      items.push({
        id: "assistant-waiting",
        role: "bot",
        kind: "waiting",
        text: t("conversation.waitingForComputerDetail", {
          computer: activity.waitingFor.label,
        }),
        title: t("conversation.waitingForComputer", {
          computer: activity.waitingFor.label,
        }),
      });
    else if (activity === "working")
      items.push({
        id: "assistant-working",
        role: "bot",
        kind: "process",
        text: "",
        title: t("conversation.working"),
        streaming: true,
      });
    return items;
  }, [
    conversation.lines,
    conversation.state,
    conversation.history.moreEarlier,
    conversation.breaks,
    conversation.pendingBreak,
    conversation.latestSession,
    conversation.waitingInbox,
    conversation.inbox,
    devices,
    item,
    itemId,
    homeMessage,
    knownItems,
    assistantId,
    onOpenTrackedChat,
    handoffOf,
    retrySaved,
    proposals,
    onAnswerProposal,
    reports,
    onReplyToReport,
    t,
  ]);

  // An item conversation with nothing in it yet says where the item came
  // from inside its empty notice: as the transcript's only row it would sit
  // at the bottom, far from the notice at the top.
  const stableMessages = useStableMessages(messages);
  const onlySource = messages.every((message) => message.id === homeSourceId);
  const sourceRow = loneHomeSource(messages);
  const historyNotice =
    conversation.state === "loading" ? (
      <Skeleton label={t("loading")} rows={3} />
    ) : conversation.state === "failed" ? (
      <Alert tone="error" title={t("conversation.loadFailed")}>
        <p>{conversation.error}</p>
        <Button onClick={() => void conversation.retry()} size="sm">
          {t("retry")}
        </Button>
      </Alert>
    ) : onlySource && !conversation.history.moreEarlier ? (
      <>
        <EmptyState
          body={t(itemId ? "items.chat.emptyBody" : "conversation.emptyBody")}
          title={t(
            itemId ? "items.chat.emptyTitle" : "conversation.emptyTitle",
          )}
        />
        {sourceRow ? (
          <p
            className="mt-2 text-center text-xs text-ink-faint"
            data-item-home-source=""
          >
            {sourceRow.text}
          </p>
        ) : null}
      </>
    ) : (
      <ChatTranscriptHistory
        moreEarlier={conversation.history.moreEarlier}
        onLoadEarlier={conversation.history.loadEarlier}
        onRetry={conversation.history.retry}
        state={conversation.history.state}
      />
    );
  // In the transcript's column, as wide as its messages.
  const history = historyNotice ? (
    <div className="mx-auto w-full max-w-[calc(var(--fdy-chat-content-max)+2*var(--fdy-chat-content-padding))] px-(--fdy-chat-content-padding)">
      {historyNotice}
    </div>
  ) : undefined;

  return (
    <Conversation
      active={conversation.working}
      activeExecutionId={conversation.latestTurnId}
      attachmentUploading={attachments.uploading}
      attachments={attachments.attachments}
      canSendDuringExecution={() => true}
      composer={{ mode: "plain", slashPicker }}
      draftWorkspace={workspace}
      onDraftChange={itemId ? undefined : checkWorkspaceDraft}
      renderDraftAction={
        itemId
          ? undefined
          : (draft) => (
              <AssistantDirectChat
                {...draft}
                assistantId={assistantId}
                attachments={attachments.attachments}
                removeSentFiles={attachments.removeSent}
                workspace={workspace}
                onOpenChat={onOpenStartedChat}
              />
            )
      }
      disabled={Boolean(itemId && conversation.state !== "ready")}
      focusMessageId={focusMessageId}
      history={history}
      onReachHistoryStart={conversation.history.loadEarlier}
      onMessageFocused={onMessageFocused}
      onAttachmentsAdd={(files) => void attachments.add(files)}
      onAttachmentsRestore={attachments.restore}
      onAttachmentRemove={attachments.remove}
      inputLabel={t("conversation.inputLabel")}
      messages={sourceRow ? noMessages : stableMessages}
      onSend={send}
      onStop={() => conversation.stopReply()}
      placeholder={t(
        itemId ? "items.chat.placeholder" : "conversation.placeholder",
      )}
      readOnly={readOnly}
      turnOutlineHost={turnOutlineHost}
      sendLabel={t("conversation.send")}
      stopLabel={t("conversation.stopReply")}
      storageKeyPrefix={conversationStoragePrefixes.chat}
      threadKey={
        itemId
          ? JSON.stringify(["assistant-item", assistantId, itemId])
          : `assistant:${agent?.workspaceId ?? ""}`
      }
    />
  );
}
