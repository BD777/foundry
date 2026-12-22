import { ToastFeedback } from "../../components/ui/toast";
import { useCallback, useEffect, useMemo, useState } from "react";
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
  DeviceProjection,
  MessageChannelView,
  PersonalAgent,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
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
import {
  DropdownMenuEntry,
  DropdownMenuLabel,
  DropdownMenuSurface,
} from "../../components/ui/row-menu-parts";
import { serverErrorText } from "../../lib/errors";
import type { ToastTone } from "../../components/ui/toast";
import { channelChatsHref } from "../../lib/in-app-navigation";
import {
  assistantHomeReports,
  assistantItems,
  readAssistantChannels,
  useLive,
} from "../../live";
import { capturePersonalAgentInbox } from "../../api/personal-agent";
import type { PendingItem } from "../../api";
import {
  annotatedPromptText,
  sentAnnotation,
  type ConversationAnnotation,
} from "../../components/conversation/annotations";
import { homeReportViews } from "./item-reports";
import { followingCount } from "./home-progress";
import {
  homeQuestionMessageId,
  homeQuestions,
  startedOnHome,
} from "../../lib/home-questions";
import { reportQuote, type ItemReportView } from "./item-report-message";
import {
  answerableProposal,
  channelCommand,
  sideSummary,
  visibleTasks,
} from "./assistant-model";
import { AssistantConversation } from "./assistant-conversation";
import type { OpenStartedChat } from "./assistant-direct-chat";
import { AssistantGate } from "./assistant-gate";
import type { AssistantFeatureEvent } from "./assistant-events";
import { AssistantCreateDialog } from "./assistant-list";
import { ItemsCard } from "./items-card";
import { StopAssistantButton } from "./stop-assistant-button";
import { closedToday } from "./items-model";
import { NeedsYouSection, type NeedsYouRequests } from "./assistant-side-card";
import { ContextCard } from "../../components/ui/context-card";
import { Dialog } from "../../components/ui/dialog";
import { useAssistant, type AssistantController } from "./use-assistant";
import { useAssistantConversation } from "./use-assistant-conversation";
import { useHomeMessageFocus } from "./use-home-message-focus";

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
  onOpenStartedChat?: OpenStartedChat;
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
  onOpenStartedChat,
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
            onOpenStartedChat={onOpenStartedChat}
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
  onOpenStartedChat,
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
  onOpenStartedChat?: OpenStartedChat;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  const conversation = useAssistantConversation(
    agent.id,
    agent.workspaceId,
    agent.formerWorkspaceIds,
  );
  // The items a handoff can name: those the shown sessions started (read by
  // message from the Server, PA-22), the open ones and those updated today.
  const sourceSession = useMemo(
    () => conversation.shownSessionIds.slice(-50),
    [conversation.shownSessionIds],
  );
  const startedItems = useLive(
    assistantItems,
    { assistantId: agent.id, query: { sourceSession } },
    { enabled: sourceSession.length > 0 },
  );
  const knownItems = useMemo(
    () => [
      ...(startedItems.data?.items ?? []),
      ...(assistant.openItems.value?.items ?? []),
      ...(assistant.todayItems.value?.items ?? []),
    ],
    [startedItems.data, assistant.openItems.value, assistant.todayItems.value],
  );
  // Delegated work the home follows while it is not itself working (PA-40):
  // its running items and its own running helpers that work on no item.
  const following = followingCount({
    items: knownItems,
    tasks: assistant.tasks,
    homeSessionIds: conversation.sessionIds,
  });
  // The open questions of the items the home started, asked where the
  // person asked for the item (PA-40), answered with the Needs you card.
  const renderRequest = needsYou?.renderRequest;
  const homeSessionIds = conversation.sessionIds;
  const questions = useMemo(() => {
    if (!renderRequest) return undefined;
    const started = new Set(
      knownItems
        .filter(
          (item) =>
            (item.assistantId ?? agent.id) === agent.id && startedOnHome(item),
        )
        .map((item) => item.id),
    );
    return {
      entries: homeQuestions(needsYou?.items ?? [], started),
      // Asked by the home itself: the card does not name the home.
      render: (entry: PendingItem) =>
        renderRequest(
          entry,
          null,
          Boolean(entry.sessionId && homeSessionIds.has(entry.sessionId)),
        ),
    };
  }, [agent.id, homeSessionIds, knownItems, needsYou?.items, renderRequest]);
  const placedQuestions = useMemo(
    () =>
      new Set(
        (questions?.entries ?? []).map((entry) =>
          homeQuestionMessageId(entry.id),
        ),
      ),
    [questions],
  );
  const focus = useHomeMessageFocus(conversation, placedQuestions);
  // What items reported to the person here (PA-36); a reply goes to the
  // item's conversation, quoting the report like a chat quote.
  const homeReports = useLive(assistantHomeReports, { assistantId: agent.id });
  const reports = useMemo(
    () => homeReportViews(homeReports.data?.reports),
    [homeReports.data],
  );
  const replyToReport = useCallback(
    async (report: ItemReportView, text: string) => {
      const annotation: ConversationAnnotation = {
        id: crypto.randomUUID(),
        sourceEventId: report.id,
        selectedText: reportQuote(report.note),
        messageAt: report.at,
      };
      await capturePersonalAgentInbox(agent.id, {
        itemId: report.itemId,
        messageId: crypto.randomUUID(),
        text: annotatedPromptText(text, [annotation]),
        annotations: [sentAnnotation(annotation)],
      });
    },
    [agent.id],
  );
  // The channels this assistant reads: a quiet way into each channel
  // workspace's conversations (DEV-234).
  const [channels, setChannels] = useState<MessageChannelView[]>();
  useEffect(() => {
    let cancelled = false;
    readAssistantChannels(agent.id)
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
  const homeLabel = home?.label.trim();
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

  // Fixed words control the assistant from its home conversation.
  async function answerCommand(text: string): Promise<boolean> {
    const command = channelCommand(text);
    if (command === "stop") {
      await stopAll();
      return true;
    }
    if (command === "resume" && stopped) {
      await resume();
      return true;
    }
    const proposal =
      command === "accept" || command === "decline"
        ? answerableProposal(assistant.proposals)
        : undefined;
    if (!proposal) return false;
    await assistant.answer(proposal, command === "accept");
    notice(
      t(command === "accept" ? "commands.accepted" : "commands.declined", {
        summary: proposal.summary,
      }),
    );
    return true;
  }

  // What the assistant has for the person, at a glance: a rail beside the
  // conversation when there is room, a sheet behind a one-line summary when
  // there is not.
  const unreadClosedIds = new Set(
    (needsYou?.items ?? [])
      .filter(
        (entry) =>
          entry.state === "open" &&
          entry.source === "item_done" &&
          entry.itemId,
      )
      .map((entry) => entry.itemId!),
  );
  const finishedItems = assistant.todayItems.value?.items ?? [];
  const todayClosed = closedToday(finishedItems);
  const todayClosedIds = new Set(todayClosed.map((item) => item.id));
  const visibleClosed = [
    ...finishedItems.filter(
      (item) =>
        item.status !== "open" &&
        unreadClosedIds.has(item.id) &&
        !todayClosedIds.has(item.id),
    ),
    ...todayClosed,
  ];
  const sideSections = (
    <>
      <NeedsYouSection
        count={needsYou?.count ?? 0}
        items={needsYou?.items}
        renderRequest={needsYou?.renderRequest}
        workspaceName={(id) =>
          workspaces.find((workspace) => workspace.id === id)?.name
        }
        onOpenItem={(itemId) => onEvent({ type: "pending.item", itemId })}
      />
      <ItemsCard
        closed={visibleClosed}
        unreadClosedIds={unreadClosedIds}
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
          {!stopped && !conversation.working && following > 0 ? (
            <Button
              aria-label={t("home.status.followingLabel", {
                count: following,
              })}
              className="h-auto gap-0.5 rounded-full px-0.5 py-0.5"
              data-home-following={following}
              onClick={() => onEvent({ type: "items.open" })}
              size="compact"
              variant="ghost"
            >
              <Badge tone="slate">
                {t("home.status.following", { count: following })}
              </Badge>
              <ChevronRight
                aria-hidden="true"
                className="flex-none text-ink-muted"
                size={14}
              />
            </Button>
          ) : (
            <Badge
              tone={
                stopped ? "warn" : conversation.working ? "online" : "neutral"
              }
            >
              {stopped
                ? t("home.stopped.title")
                : conversation.working
                  ? t("home.status.working")
                  : t("home.status.ready")}
            </Badge>
          )}
          <Button
            className="ml-auto"
            onClick={() => onEvent({ type: "settings.open" })}
            variant="ghost"
          >
            <SlidersHorizontal aria-hidden="true" size={15} />
            {t("home.openSettings")}
          </Button>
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
            title={
              homeLabel && homeLabel !== agent.homeDeviceId
                ? t("home.offline.title", { device: homeLabel })
                : t("home.offline.unknownTitle")
            }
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
        <AssistantConversation
          agent={agent}
          answerCommand={answerCommand}
          conversation={conversation}
          devices={devices}
          focusMessageId={focus.focusMessageId}
          knownItems={knownItems}
          notify={notify}
          onMessageFocused={focus.onMessageFocused}
          onOpenStartedChat={onOpenStartedChat}
          onReplyToReport={replyToReport}
          questions={questions}
          reports={reports}
          tasks={assistant.tasks}
          proposalActions={{
            proposals: assistant.proposals,
            onAnswer: assistant.answer,
          }}
          workspaces={workspaces}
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
