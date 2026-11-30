import { ToastFeedback } from "../../components/ui/toast";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  ChevronRight,
  MessagesSquare,
  MessageSquarePlus,
  Play,
  Plus,
  SlidersHorizontal,
  Sparkles,
  UsersRound,
} from "lucide-react";
import type {
  AgentProfileProjection,
  AssistantSummary,
  ChatAttachment,
  DeviceProjection,
  MessageChannelView,
  PersonalAgent,
  PersonalAgentInboxEntry,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { Conversation } from "../../components/conversation/conversation";
import { conversationStoragePrefixes } from "../../components/conversation/conversation-storage";
import { useChatAttachments } from "../../components/conversation/use-chat-attachments";
import type { ChatMessageItem } from "../../components/conversation/conversation-types";
import type { ConversationAnnotation } from "../../components/conversation/annotations";
import {
  viewHandoff,
  type TurnHandoff,
} from "../../components/conversation/turn-handoffs";
import { Alert } from "../../components/ui/alert";
import { AppLink } from "../../components/ui/app-link";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { EmptyState } from "../../components/ui/empty-state";
import {
  DropdownMenuEntry,
  DropdownMenuLabel,
  DropdownMenuSurface,
} from "../../components/ui/row-menu-parts";
import { serverErrorText } from "../../lib/errors";
import type { ToastTone } from "../../components/ui/toast";
import { channelChatsHref } from "../../lib/in-app-navigation";
import { ApiError, listMessageChannels } from "../../api";
import {
  answerableProposal,
  assistantActivity,
  type AssistantLine,
  channelCommand,
  placeProposals,
  sideSummary,
  visibleTasks,
  waitingReasonKey,
  withoutRetiredUpkeepTurns,
} from "./assistant-model";
import { AssistantGate } from "./assistant-gate";
import type { AssistantFeatureEvent } from "./assistant-events";
import { AssistantCreateDialog } from "./assistant-list";
import { ItemsCard } from "./items-card";
import { StopAssistantButton } from "./stop-assistant-button";
import { closedToday } from "./items-model";
import { ProposalCard } from "./proposal-card";
import { NeedsYouSection, type NeedsYouRequests } from "./assistant-side-card";
import { ContextCard } from "../../components/ui/context-card";
import { Dialog } from "../../components/ui/dialog";
import { useAssistant, type AssistantController } from "./use-assistant";
import { useAssistantConversation } from "./use-assistant-conversation";
import { contextStartOf } from "./conversation-breaks";
import { Skeleton } from "../../components/ui/loading";

export interface AssistantHomeProps {
  /** The assistant this route belongs to; absent only while bootstrapping. */
  assistantId?: string;
  /** For switching assistants from the conversation title. */
  assistants?: AssistantSummary[];
  /** Every computer the person can see; their own ones carry `owned`. */
  devices: DeviceProjection[];
  /** What the computers run, for the assistant's conversations. */
  agentProfiles: AgentProfileProjection[];
  /** For the names of the projects work goes to. */
  workspaces: WorkspaceProjection[];
  /**
   * The requests that need the person, as the sidebar counts them: its
   * count and the list its newest rows come from. Absent until read.
   */
  needsYou?: NeedsYouRequests;
  onEvent: (event: AssistantFeatureEvent) => void;
}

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

/**
 * The assistant's home (/assistants/{id}): one conversation with proposals in
 * it, what it is doing, and the stop switch. It reads the assistant's own
 * project directly and never changes the project the rest of Foundry shows.
 */
export function AssistantHome({
  assistantId,
  assistants = [],
  devices,
  workspaces,
  needsYou,
  onEvent,
}: AssistantHomeProps) {
  const assistant = useAssistant(assistantId);
  return (
    <AssistantGate
      assistant={assistant}
      devices={devices}
      onConnectComputer={() => onEvent({ type: "devices.open" })}
    >
      {(agent, overview) => {
        const home = devices.find((device) => device.id === agent.homeDeviceId);
        return (
          <AssistantHomeReady
            agent={agent}
            assistant={assistant}
            assistants={assistants}
            devices={devices}
            home={home}
            homeOnline={
              home ? home.status === "connected" : overview.homeDeviceOnline
            }
            needsYou={needsYou}
            onEvent={onEvent}
            workspaces={workspaces}
          />
        );
      }}
    </AssistantGate>
  );
}

function AssistantHomeReady({
  agent,
  assistant,
  assistants,
  devices,
  home,
  homeOnline,
  needsYou,
  onEvent,
  workspaces,
}: {
  agent: PersonalAgent;
  assistant: AssistantController;
  assistants: AssistantSummary[];
  devices: DeviceProjection[];
  home: DeviceProjection | undefined;
  homeOnline: boolean;
  needsYou: NeedsYouRequests | undefined;
  onEvent: (event: AssistantFeatureEvent) => void;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  const conversation = useAssistantConversation(
    agent.id,
    agent.workspaceId,
    agent.formerWorkspaceIds,
  );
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
  // The items a handoff can name: the open ones and those updated today.
  const knownItems = useMemo(
    () => [
      ...(assistant.openItems.value?.items ?? []),
      ...(assistant.todayItems.value?.items ?? []),
    ],
    [assistant.openItems.value, assistant.todayItems.value],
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
  // The channels this assistant reads: a quiet way into each channel
  // workspace's conversations (DEV-234).
  const [channels, setChannels] = useState<MessageChannelView[]>();
  useEffect(() => {
    let cancelled = false;
    listMessageChannels(agent.id)
      .then((list) => {
        if (!cancelled) setChannels(list.channels);
      })
      .catch(() => {
        if (!cancelled) setChannels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id]);
  const channelLinks = (channels ?? []).filter(
    (view) => view.workspace !== undefined,
  );
  const [switching, setSwitching] = useState<"stop" | "resume">();
  const [switchError, setSwitchError] = useState("");
  // The person's new topic (DEV-336).
  const [startingTopic, setStartingTopic] = useState(false);
  const [topicError, setTopicError] = useState("");
  async function newTopic() {
    setStartingTopic(true);
    setTopicError("");
    try {
      await conversation.newTopic();
    } catch (reason) {
      setTopicError(serverErrorText(reason));
    } finally {
      setStartingTopic(false);
    }
  }
  const [creating, setCreating] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const stopped = agent.state === "stopped";
  const name = agent.settings.assistantName.trim() || t("defaultName");
  const canCreate = devices.some((device) => device.owned);
  const notify = useCallback(
    async (message: string, tone?: ToastTone) => {
      onEvent(
        tone
          ? { type: "notice.requested", message, tone }
          : { type: "notice.requested", message },
      );
    },
    [onEvent],
  );
  const notice = (message: string) => void notify(message);
  // Files for the next message, uploaded to the assistant's home workspace
  // and carried into its inbox entry, exactly as a chat's composer does.
  const attachments = useChatAttachments({
    notify,
    workspaceId: agent.workspaceId,
  });
  const { reset: resetAttachments } = attachments;
  useEffect(() => {
    resetAttachments();
  }, [agent.id, resetAttachments]);
  async function stopAll(): Promise<void> {
    notice(await assistant.stopAll());
  }
  async function resume(): Promise<void> {
    notice(await assistant.resume());
  }
  async function flip(action: "stop" | "resume"): Promise<void> {
    setSwitching(action);
    setSwitchError("");
    try {
      await (action === "stop" ? stopAll() : resume());
    } catch (reason) {
      setSwitchError(serverErrorText(reason));
    } finally {
      setSwitching(undefined);
    }
  }

  // The fixed words are answered here, before the model (§4, §8).
  async function send(
    text: string,
    queuedAttachments?: ChatAttachment[],
    options?: {
      idempotencyKey?: string;
      annotations?: ConversationAnnotation[];
    },
  ): Promise<true | "replied" | false> {
    const files = queuedAttachments ?? attachments.attachments;
    if (attachments.uploading) {
      await notify(t("conversation.uploadingWait"));
      return false;
    }
    // A message with files is a normal message, never a fixed word.
    const command = files.length ? undefined : channelCommand(text);
    if (command === "stop") {
      await stopAll();
      return "replied";
    }
    if (command === "resume" && stopped) {
      await resume();
      return "replied";
    }
    const proposal =
      command === "accept" || command === "decline"
        ? answerableProposal(assistant.proposals)
        : undefined;
    if (proposal) {
      await assistant.answer(proposal, command === "accept");
      notice(
        t(command === "accept" ? "commands.accepted" : "commands.declined", {
          summary: proposal.summary,
        }),
      );
      return "replied";
    }
    await conversation.send(
      text,
      options?.idempotencyKey ?? crypto.randomUUID(),
      files,
      options?.annotations,
    );
    if (!queuedAttachments) attachments.removeSent(files);
    return true;
  }

  const messages = useMemo(() => {
    const firstAt = conversation.lines[0]?.at ?? "";
    const shown = assistant.proposals.filter(
      (proposal) =>
        proposal.status === "pending" ||
        (firstAt !== "" && proposal.createdAt >= firstAt),
    );
    const items: ChatMessageItem[] = [];
    const visibleLines = withoutRetiredUpkeepTurns(conversation.lines);
    // Where each later part of the conversation began, and why (DEV-336).
    const breakBefore = new Map(
      conversation.breaks
        .filter((entry) => entry.nextSessionId)
        .map((entry) => [entry.nextSessionId!, entry]),
    );
    if (conversation.earlierCount > 0)
      items.push({
        id: "assistant-earlier",
        role: "bot",
        kind: "boundary",
        text: (
          <Button
            onClick={() => conversation.showEarlier()}
            size="sm"
            variant="ghost"
          >
            <ChevronDown aria-hidden="true" size={14} />
            {t("conversation.earlier", { count: conversation.earlierCount })}
          </Button>
        ),
      });
    for (const entry of placeProposals(visibleLines, shown)) {
      if ("proposal" in entry) {
        const { proposal } = entry;
        items.push({
          id: `proposal:${proposal.id}`,
          role: "bot",
          at: proposal.createdAt,
          text: (
            <ProposalCard
              onAnswer={(accept) => assistant.answer(proposal, accept)}
              proposal={proposal}
            />
          ),
        });
        continue;
      }
      const { line } = entry;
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
        handoffs: line.handoffs?.map(handoffOf),
        inputSource: line.inputSource,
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
    conversation.breaks,
    conversation.earlierCount,
    conversation.pendingBreak,
    conversation.showEarlier,
    conversation.latestSession,
    conversation.waitingInbox,
    conversation.inbox,
    devices,
    handoffOf,
    retrySaved,
    assistant.proposals,
    t,
  ]);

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
    ) : messages.length === 0 ? (
      <EmptyState
        body={t("conversation.emptyBody")}
        title={t("conversation.emptyTitle")}
      />
    ) : undefined;
  // In the transcript's column, as wide as its messages.
  const history = historyNotice ? (
    <div className="mx-auto w-full max-w-[calc(var(--fdy-chat-content-max)+2*var(--fdy-chat-content-padding))] px-(--fdy-chat-content-padding)">
      {historyNotice}
    </div>
  ) : undefined;

  // What the assistant has for the person, at a glance: a rail beside the
  // conversation when there is room, a sheet behind a one-line summary when
  // there is not.
  const sideSections = (
    <>
      <NeedsYouSection
        count={needsYou?.count ?? 0}
        items={needsYou?.items}
        onOpenItem={(itemId) => onEvent({ type: "pending.item", itemId })}
      />
      <ItemsCard
        closed={closedToday(assistant.todayItems.value?.items ?? [])}
        onOpenAll={() => onEvent({ type: "items.open" })}
        onOpenItem={(itemId) => onEvent({ type: "items.open", itemId })}
        onTick={assistant.setItemDone}
        open={assistant.openItems.value}
        openError={assistant.openItems.error || assistant.todayItems.error}
        projectName={(id) =>
          workspaces.find((workspace) => workspace.id === id)?.name
        }
        tasks={assistant.tasks}
      />
    </>
  );
  const summary = sideSummary({
    needsYou: needsYou?.count ?? 0,
    list: assistant.openItems.value?.total ?? 0,
    tasks: visibleTasks(assistant.tasks).active.length,
  });

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_320px] grid-rows-[auto_minmax(0,1fr)] max-[1100px]:grid-cols-[minmax(0,1fr)] max-[1100px]:grid-rows-[auto_auto_minmax(0,1fr)]">
      <header className="col-span-full grid gap-2.5 border-b border-line px-5.5 pt-4.5 pb-3.5 max-sidebar:px-4 max-sidebar:pt-3.5 max-sidebar:pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-2">
          <h1 className="text-2xl leading-tight font-semibold wrap-anywhere text-ink">
            <AssistantTitleMenu
              assistants={assistants}
              canCreate={canCreate}
              currentAssistantId={agent.id}
              name={name}
              onAll={() => onEvent({ type: "assistants.open" })}
              onCreate={() => setCreating(true)}
              onSelect={(assistantId) =>
                onEvent({ type: "assistant.open", assistantId })
              }
            />
          </h1>
          <Badge tone={stopped ? "warn" : "online"}>
            {stopped ? t("home.stopped.title") : t("settings.status.running")}
          </Badge>
        </div>
        <p className="max-w-[680px] text-sm leading-[1.55] text-ink-muted max-sidebar:hidden">
          {t("home.intro")}
        </p>
        <div className="flex flex-wrap gap-2">
          {stopped ? (
            <Button
              aria-busy={switching === "resume"}
              disabled={Boolean(switching)}
              onClick={() => void flip("resume")}
              variant="primary"
            >
              <Play aria-hidden="true" size={15} />
              {switching === "resume" ? t("home.resuming") : t("home.resume")}
            </Button>
          ) : (
            <StopAssistantButton
              busy={switching === "stop"}
              helperCount={visibleTasks(assistant.tasks).active.length}
              onStop={() => void flip("stop")}
            />
          )}
          <Button
            aria-busy={startingTopic}
            disabled={
              startingTopic ||
              !conversation.latestSession ||
              Boolean(conversation.pendingBreak)
            }
            onClick={() => void newTopic()}
            variant="ghost"
          >
            <MessageSquarePlus aria-hidden="true" size={15} />
            {t("conversation.newTopic")}
          </Button>
          <Button
            onClick={() => onEvent({ type: "settings.open" })}
            variant="ghost"
          >
            <SlidersHorizontal aria-hidden="true" size={15} />
            {t("home.openSettings")}
          </Button>
        </div>
        {channelLinks.length ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
            {channelLinks.map((view) => (
              <AppLink
                className="inline-flex items-center gap-1 rounded-xs text-ink-muted hover:text-ink"
                href={channelChatsHref(view.workspace!.id)}
                key={view.channel.id}
              >
                <MessagesSquare aria-hidden="true" size={13} />
                <span>
                  {t("home.channelConversations", {
                    source:
                      view.channel.source.label || view.channel.source.kind,
                    count: view.conversationCount,
                  })}
                </span>
              </AppLink>
            ))}
          </div>
        ) : null}
        {switchError ? (
          <ToastFeedback tone="error" title={t("loadFailed")}>
            {switchError}
          </ToastFeedback>
        ) : null}
        {topicError ? (
          <ToastFeedback tone="error" title={t("conversation.newTopicFailed")}>
            {topicError}
          </ToastFeedback>
        ) : null}
        {stopped ? (
          <Alert tone="warning" title={t("home.stopped.title")}>
            {t("home.stopped.body")}
          </Alert>
        ) : null}
        {homeOnline ? null : (
          <Alert
            tone="warning"
            title={t("home.offline.title", {
              device: home?.label ?? agent.homeDeviceId,
            })}
          >
            <p>{t("home.offline.body")}</p>
            <Button
              onClick={() =>
                onEvent({ type: "settings.open", section: "status" })
              }
              size="inline"
              variant="link"
            >
              {t("home.offline.action")}
            </Button>
          </Alert>
        )}
      </header>
      <section
        aria-label={t("conversation.label")}
        className="fdy-pa-home-conversation flex min-h-0 min-w-0 flex-col max-[1100px]:row-start-3"
      >
        <Conversation
          active={conversation.working}
          activeExecutionId={conversation.latestTurnId}
          attachmentUploading={attachments.uploading}
          attachments={attachments.attachments}
          canSendDuringExecution={() => true}
          composer={{ mode: "plain" }}
          history={history}
          onAttachmentsAdd={(files) => void attachments.add(files)}
          onAttachmentsRestore={attachments.restore}
          onAttachmentRemove={attachments.remove}
          inputLabel={t("conversation.inputLabel")}
          messages={messages}
          onSend={send}
          onStop={() => conversation.stopReply()}
          placeholder={t("conversation.placeholder")}
          sendLabel={t("conversation.send")}
          stopLabel={t("conversation.stopReply")}
          storageKeyPrefix={conversationStoragePrefixes.chat}
          threadKey={`assistant:${agent.workspaceId}`}
        />
      </section>
      <div className="min-h-0 min-w-0 overflow-y-auto pt-4.5 pr-4.5 pb-5 pl-1 max-[1100px]:hidden">
        <ContextCard aria-label={t("home.side")}>{sideSections}</ContextCard>
      </div>
      <div className="hidden border-b border-line max-[1100px]:row-start-2 max-[1100px]:block">
        <Button
          aria-haspopup="dialog"
          aria-label={`${t("home.summary.open")}: ${summary.map((part) => t(part.key, { count: part.count })).join(" · ") || t("home.summary.nothing")}`}
          className="h-auto w-full justify-between gap-2 rounded-none px-5.5 py-2.5 text-left text-sm font-normal text-ink active:scale-100 max-sidebar:px-4"
          onClick={() => setSheetOpen(true)}
          variant="ghost"
        >
          <span className="min-w-0 truncate">
            {summary.length ? (
              summary.map((part, index) => (
                <span key={part.key}>
                  {index ? <span className="text-ink-faint"> · </span> : null}
                  {t(part.key, { count: part.count })}
                </span>
              ))
            ) : (
              <span className="text-ink-muted">
                {t("home.summary.nothing")}
              </span>
            )}
          </span>
          <ChevronRight
            aria-hidden="true"
            className="flex-none text-ink-muted"
            size={16}
          />
        </Button>
      </div>
      <Dialog
        bodyClassName="p-0 max-[700px]:p-0"
        onClose={() => setSheetOpen(false)}
        open={sheetOpen}
        side="right"
        title={t("home.side")}
      >
        <ContextCard className="rounded-none shadow-none">
          {sideSections}
        </ContextCard>
      </Dialog>
      <AssistantCreateDialog
        devices={devices}
        onClose={() => setCreating(false)}
        onCreated={(assistantId) =>
          onEvent({ type: "assistant.created", assistantId })
        }
        open={creating}
      />
    </div>
  );
}

function AssistantTitleMenu({
  assistants,
  canCreate,
  currentAssistantId,
  name,
  onAll,
  onCreate,
  onSelect,
}: {
  assistants: AssistantSummary[];
  canCreate: boolean;
  currentAssistantId: string;
  name: string;
  onAll: () => void;
  onCreate: () => void;
  onSelect: (assistantId: string) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const label = t("assistants.switcher.open");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`${label}: ${name}`}
          className="h-auto min-w-0 max-w-full justify-start gap-1.5 rounded-sm px-0 py-0 text-left text-2xl leading-tight font-semibold whitespace-normal wrap-anywhere text-ink active:scale-100"
          title={name}
          variant="ghost"
        >
          <span className="min-w-0">{name}</span>
          <ChevronDown
            aria-hidden="true"
            className="flex-none text-ink-muted"
            size={18}
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSurface
          align="start"
          aria-label={label}
          className="min-w-[240px]"
          side="bottom"
        >
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          {assistants.map((assistant) => {
            const assistantName = assistant.name.trim() || t("defaultName");
            return (
              <DropdownMenuEntry
                icon={<Sparkles aria-hidden="true" size={15} />}
                key={assistant.id}
                onSelect={() => onSelect(assistant.id)}
                reason={
                  assistant.isDefault ? t("assistants.default") : undefined
                }
                selected={assistant.id === currentAssistantId}
              >
                {assistantName}
              </DropdownMenuEntry>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuEntry
            icon={<UsersRound aria-hidden="true" size={15} />}
            onSelect={onAll}
          >
            {t("assistants.all")}
          </DropdownMenuEntry>
          <DropdownMenuEntry
            disabled={!canCreate}
            icon={<Plus aria-hidden="true" size={15} />}
            onSelect={onCreate}
          >
            {t("assistants.new")}
          </DropdownMenuEntry>
        </DropdownMenuSurface>
      </DropdownMenuPortal>
    </DropdownMenu>
  );
}
