import type { ToastTone } from "../../components/ui/toast";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentProfileProjection,
  AgentProjection,
  AgentSession,
  ChatThread,
  DeviceProjection,
  WorkspaceProjection,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import {
  accountUsageTarget,
  latestObservedAccountUsage,
} from "./context/chat-account-usage-model";
import { archivedChatRows } from "./archive/chat-archive-model";
import { ChatArchiveBanner } from "./archive/chat-archive-banner";
import { ArchivedChatsView } from "./archive/archived-chats-view";
import { useChatArchive } from "./archive/use-chat-archive";
import { getChat, stopBackgroundTask } from "../../api";
import { i18n } from "../../i18n";
import {
  composerSlashItems,
  type ComposerSlashSkills,
} from "../../components/conversation/composer-slash";
import { shortUnavailableReason } from "../../lib/agent-picker";
import { chatComposerChoices, chatSortValue } from "./thread/chat-model";
import {
  chatHasQueue,
  chatSessionLink,
  latestThreadSession,
  sessionLinkView,
  unlistedLinkedSessionIds,
} from "./session/chat-session-model";
import { useSessionLinks } from "./session/use-session-links";
import {
  chatMessageItems,
  chatViewMessages,
} from "./thread/chat-message-items";
import {
  viewHandoff,
  type TurnHandoff,
  type TurnHandoffLookups,
} from "../../components/conversation/turn-handoffs";
import { ChatSurface, type ChatSurfaceProps } from "./lazy-chat-surface";
import {
  chatContextCardForSessions,
  runningBackgroundWork,
} from "./context/chat-context-model";
import {
  liveThreadSchedule,
  threadScheduleWakes,
} from "./context/chat-schedule-model";
import { chatDetailHydrationId } from "./thread/chat-hydration-policy";
import { useChatTranscript } from "./thread/use-chat-transcript";
import { useNativeChatHistory } from "./thread/use-native-chat-history";
import { useChatSelection } from "./session/use-chat-selection";
import { useChatGroupMembers } from "./session/use-chat-group-members";
import { useFollowLinkedChat } from "./session/use-linked-chat-session";
import { selectedChatNotices } from "./thread/chat-thread-notice";
import { ChatTranscriptHistory } from "./thread/chat-transcript-history";
import { useChatSubagents } from "./context/use-chat-subagents";
import {
  useChatOutbox,
  usePruneDeliveredOutbox,
} from "./composer/use-chat-outbox";
import { useStableValue } from "./use-stable-value";
import { useChatRuntime } from "./session/use-chat-runtime";
import { useExternalConnectionSetups } from "../../components/external-connection-setup/use-external-connection-setups";
import { useRuntimeReadinessActions } from "./session/use-runtime-readiness-actions";
import { useChatQueue } from "./composer/use-chat-queue";
import { useChatListItems } from "./list/use-chat-list-items";
import { receivedAnnotations } from "../../components/conversation/received-annotations";
import { useChatAttachments } from "../../components/conversation/use-chat-attachments";
import { useChatSend } from "./composer/use-chat-send";
import { workspaceDenial } from "../../lib/workspace-access";
import { migrationPauseReason } from "../../components/workspace/workspace-migration";
import { issuesEnabled } from "../../lib/feature-flags";
import { deviceAwaitedBy } from "../../lib/device-wait";
import {
  conversationStorageKey,
  conversationStoragePrefixes,
  forgetConversation,
} from "../../components/conversation/conversation-storage";

const noSessions: AgentSession[] = [];

export type ChatFeatureEvent =
  | { chatId: string; type: "chat.selected" }
  | { message: string; tone?: ToastTone; type: "notice.requested" }
  | { source: string; type: "issue.draft.requested" }
  /** A session started, continued or stopped, as the server answered. */
  | { session: AgentSession; type: "session.answered" }
  | {
      sessions: AgentSession[];
      type: "thread.details.loaded";
      workspaceId: string;
    };

const noProviderHealth: readonly ProviderHealth[] = [];

export interface UseChatFeatureInput {
  active: boolean;
  archivedView?: boolean;
  embedded?: ChatSurfaceProps["embedded"];
  agents: AgentProjection[];
  nativeChats: ChatThread[];
  /** The workspace's device, named while it is offline. */
  device?: DeviceProjection;
  deviceOnline: boolean;
  /** Every listed device: the one a queued session waits for is named. */
  devices: readonly DeviceProjection[];
  onEvent: (event: ChatFeatureEvent) => Promise<void> | void;
  profiles: AgentProfileProjection[];
  /** Each device's runtimes: a missing one is offered for install (DEV-088). */
  providerHealth?: readonly ProviderHealth[];
  /** Not switching workspace: a chat the list lacks is looked up by id. */
  ready?: boolean;
  selectedChatId: string;
  sessions: AgentSession[];
  /** The composer "/" menu: workspace skills and each agent's own. */
  slashSkills?: ComposerSlashSkills;
  workspaceId: string;
  workspace?: WorkspaceProjection;
  viewerId?: string;
  /** The workspaces the person may open, to name another one's chat. */
  workspaces?: readonly WorkspaceProjection[];
  /** Open pending items per chat (DEV-079). */
  pendingCounts?: Readonly<Record<string, number>>;
  /** What the open chat waits for the person on, from the shell (pending). */
  threadAttention?: ReactNode;
}

/**
 * Persistent controller for the Chat feature. It is called by the app shell so
 * drafts and attachments survive route changes, while every Chat-only state
 * remains private to this module.
 */
export function useChatFeature({
  active,
  agents,
  nativeChats: listedNativeChats,
  archivedView = false,
  embedded,
  device,
  deviceOnline,
  devices,
  onEvent,
  profiles,
  providerHealth = noProviderHealth,
  ready = true,
  selectedChatId,
  sessions: listedSessions,
  slashSkills,
  workspaceId,
  workspace,
  workspaces,
  pendingCounts,
  threadAttention,
  viewerId,
}: UseChatFeatureInput): ReactElement {
  const { i18n: activeI18n } = useTranslation();
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const emit = useCallback(
    (event: ChatFeatureEvent): Promise<void> =>
      Promise.resolve(onEventRef.current(event)),
    [],
  );

  const archive = useChatArchive(workspaceId, {
    active: active && !embedded,
    rows: archivedView,
  });
  const nativeChats = useMemo(
    () => [
      ...listedNativeChats,
      ...archive.chats.filter(
        (chat) => !listedNativeChats.some((item) => item.id === chat.id),
      ),
    ],
    [listedNativeChats, archive.chats],
  );
  const archiveSessions = useMemo(
    () => [
      ...listedSessions,
      ...archive.sessions.filter(
        (session) => !listedSessions.some((item) => item.id === session.id),
      ),
    ],
    [listedSessions, archive.sessions],
  );
  // A folder's chats older than the list's own window; the folder reads them
  // on demand instead of hiding them.
  const groupMembers = useChatGroupMembers(
    workspaceId,
    active && ready && !archivedView,
  );
  const listedAndMembers = useMemo(() => {
    if (!groupMembers.sessions.length) return archiveSessions;
    const known = new Set(archiveSessions.map((session) => session.id));
    return [
      ...archiveSessions,
      ...groupMembers.sessions.filter((session) => !known.has(session.id)),
    ];
  }, [archiveSessions, groupMembers.sessions]);
  const [chatDetail, setChatDetail] = useState<ChatThread>();
  const [contextPanelVisible, setContextPanelVisible] = useState(false);
  const previousWorkspaceIdRef = useRef(workspaceId);

  const selection = useChatSelection({
    nativeChats,
    ready: active && ready && !archivedView,
    selectedChatId,
    sessions: listedAndMembers,
    workspaceId,
  });
  const { selectedThread, sessions, threads, unlistedSelection } = selection;
  // A chat no list holds and no session answers to may be an archived native
  // chat: archived chats are listed only in the archive view, so it is read
  // on its own. The chat is not reported missing before that read answers.
  const missingSelection =
    selection.linked.state === "missing" ? selectedChatId : "";
  const openArchivedChat = archive.openChat;
  useEffect(() => {
    if (missingSelection) void openArchivedChat(missingSelection);
  }, [missingSelection, openArchivedChat]);
  const followingLinkedChat = useFollowLinkedChat(
    selection.linked,
    selectedChatId,
    active && ready && !archivedView && !embedded,
  );
  const archivedChatRead =
    archive.opened?.id === missingSelection && archive.opened.done;
  const linkedForNotice =
    missingSelection && !archivedChatRead
      ? ({ state: "loading" } as const)
      : selection.linked;
  const threadSessions = selectedThread?.sessions ?? noSessions;
  const chatForTracking = threadSessions.at(-1);
  const transcript = useChatTranscript({
    onLoaded: (loaded) => {
      selection.mergeLinkedDetails(loaded);
      void emit({
        sessions: loaded,
        type: "thread.details.loaded",
        workspaceId,
      });
    },
    sessions: threadSessions,
    threadId: selectedThread?.id,
    workspaceId,
  });
  const visibleWorkspaceChat =
    active &&
    !archivedView &&
    chatForTracking?.source === "chat" &&
    viewerId &&
    chatForTracking.createdByUserId === viewerId &&
    !chatForTracking.parentSessionId &&
    !chatForTracking.issueId &&
    !chatForTracking.role &&
    !chatForTracking.channelOrigin
      ? chatForTracking
      : undefined;
  const displayedAnswer =
    visibleWorkspaceChat &&
    transcript.state.threadId === selectedThread?.id &&
    !transcript.state.loading &&
    !transcript.state.failed
      ? (visibleWorkspaceChat.answerRevision ?? "")
      : "";
  const subagents = useChatSubagents({
    panelVisible: contextPanelVisible,
    sessions: threadSessions,
    workspaceId,
  });
  const subagentsBySession = subagents.bySession;
  const outbox = useChatOutbox(workspaceId);
  const sortedNativeChats = useMemo(
    () =>
      nativeChats
        .filter((chat) => !chat.workspaceId || chat.workspaceId === workspaceId)
        .sort((left, right) => chatSortValue(left) - chatSortValue(right)),
    [nativeChats, workspaceId],
  );
  const selectedChatSummary = useMemo(() => {
    if (!selectedChatId) {
      return undefined;
    }
    return sortedNativeChats.find((chat) => chat.id === selectedChatId);
  }, [selectedChatId, sortedNativeChats]);
  const selectedChat = useMemo(() => {
    if (
      chatDetail &&
      chatDetail.id === selectedChatSummary?.id &&
      (!selectedChatSummary.workspaceId ||
        chatDetail.workspaceId === selectedChatSummary.workspaceId)
    ) {
      return chatDetail;
    }
    return selectedChatSummary;
  }, [chatDetail, selectedChatSummary]);
  const conversationThreadKey = `${workspaceId}:${selectedThread?.id ?? selectedChat?.id ?? "new"}`;
  // An open native chat pages back through its device instead.
  const nativeHistory = useNativeChatHistory(
    selectedThread ? undefined : selectedChat,
  );
  const history = selectedThread || !selectedChat ? transcript : nativeHistory;

  const notify = useCallback(
    (message: string, tone?: ToastTone): Promise<void> =>
      emit({ message, tone, type: "notice.requested" }),
    [emit],
  );
  // A link's message is read back to only in the chat the loader shows.
  const seekMessage =
    history === transcript && transcript.state.threadId !== selectedThread?.id
      ? undefined
      : history.seekMessage;
  const messageMissing = useCallback(
    () => void notify(i18n.t("chat:history.messageMissing"), "warning"),
    [notify],
  );
  const {
    agentOptions,
    claudeEffort,
    claudePermissionMode,
    codexApprovalPolicy,
    antigravityEffort,
    antigravityPermissionMode,
    codexReasoningEffort,
    codexSandboxMode,
    codexSpeed,
    modelLoadFailed,
    modelLoading,
    modelOptions,
    modelValue,
    resetOverride,
    retryModels,
    selectedAgent,
    selectedAgentMissing,
    selectAgent,
    updateOverride,
  } = useChatRuntime({
    active,
    agents,
    onNotice: notify,
    profiles,
    selectedChat,
    selectedChatId,
    selectedThread,
    threadKey: conversationThreadKey,
    workspaceId,
  });
  // Connections the person has elsewhere, offered for this device (DEV-086).
  const connectionSetups = useExternalConnectionSetups({
    active,
    agents,
    deviceId: workspace?.deviceId ?? device?.id,
    profiles,
    onSelectAgent: selectAgent,
  });
  const readinessActions = useRuntimeReadinessActions({
    agents,
    device: devices.find(
      (row) => row.id === (workspace?.deviceId ?? device?.id),
    ),
    providerHealth,
  });
  const composerChoices = (agent: AgentProjection) =>
    chatComposerChoices(
      agent,
      {
        claudeEffort,
        claudePermissionMode,
        codexApprovalPolicy,
        antigravityEffort,
        antigravityPermissionMode,
        codexReasoningEffort,
        codexSandboxMode,
        codexSpeed,
        model: modelValue,
      },
      { selectedChat, thread: selectedThread },
    );
  // A new or native chat's queued messages wait in the composer for a session.
  const queue = useChatQueue({
    workspaceId,
    chatId:
      selectedThread &&
      !unlistedSelection &&
      chatHasQueue(selectedThread.id, threadSessions)
        ? selectedThread.id
        : undefined,
    runSettings: () => (selectedAgent ? composerChoices(selectedAgent) : {}),
    onSent: (chatId, items) =>
      items.forEach((item) =>
        outbox.add({
          // The annotations the text's wrapper stands for: the transcript
          // shows them as chips, and matches the message by them.
          annotations: receivedAnnotations(item.annotations),
          at: item.updatedAt || new Date().toISOString(),
          attachments: item.attachments,
          id: item.id,
          inputId: item.id,
          sessionId: item.sentSessionId,
          state: "accepted",
          text: item.text,
          threadId: chatId,
        }),
      ),
  });
  const attachments = useChatAttachments({ notify, workspaceId });
  const chatSend = useChatSend({
    attachments,
    composerChoices,
    deviceOnline,
    emit,
    notify,
    outbox,
    selectedAgent,
    selectedChat,
    selectedChatId,
    selectedThread,
    sessions,
    threadKey: conversationThreadKey,
    workspaceId,
  });
  const { activeSession } = chatSend;
  const awaitedDevice = deviceAwaitedBy(activeSession, devices);
  useEffect(() => {
    if (previousWorkspaceIdRef.current === workspaceId) {
      return;
    }
    previousWorkspaceIdRef.current = workspaceId;
    chatSend.reset();
    attachments.reset();
    setChatDetail(undefined);
  }, [workspaceId]);

  useEffect(() => {
    if (!selectedChatSummary) {
      setChatDetail(undefined);
      return;
    }
    const hydrationId = chatDetailHydrationId({
      hydratedChatId: chatDetail?.id,
      selectedSummary: selectedChatSummary,
      threadSelected: Boolean(selectedThread),
    });
    if (!hydrationId) {
      return;
    }
    const controller = new AbortController();
    void getChat(hydrationId, { signal: controller.signal })
      .then((chat) => {
        if (!controller.signal.aborted) {
          setChatDetail(chat);
        }
      })
      .catch(() => {
        // The summary remains usable for the chat list and composer, and an
        // aborted read belongs to a selection the user already left.
      });
    return () => {
      controller.abort();
    };
  }, [chatDetail?.id, selectedChatSummary, selectedThread, workspaceId]);

  const projection = useMemo(
    () =>
      chatViewMessages({
        chat: nativeHistory.chat ?? selectedChat,
        devices,
        outbox: outbox.entries,
        suppressedResponseFingerprints: subagents.responseFingerprints,
        thread: selectedThread,
      }),
    [
      devices,
      nativeHistory.chat,
      outbox.entries,
      selectedChat,
      selectedThread,
      subagents.responseFingerprints,
    ],
  );
  const viewMessages = projection.messages;
  usePruneDeliveredOutbox(outbox, projection.delivered);
  const agentActive = Boolean(activeSession);
  // The sessions the chats name: those that started them, those that sent
  // the open chat a message, and those a turn handed work to (DEV-250); the
  // list names those it holds.
  const linkedIds = useMemo(
    () => [
      ...viewMessages.flatMap((message) =>
        message.sentBySessionId ? [message.sentBySessionId] : [],
      ),
      ...viewMessages.flatMap(
        (message) =>
          message.handoffs?.flatMap((handoff) =>
            handoff.sessionId ? [handoff.sessionId] : [],
          ) ?? [],
      ),
    ],
    [viewMessages],
  );
  const namedSessions = useSessionLinks(
    useMemo(
      () => unlistedLinkedSessionIds(threads, linkedIds),
      [linkedIds, threads],
    ),
  );
  // The side panel follows the transcript a moment later, and only renders
  // again when what it shows changed.
  const contextSessions = useDeferredValue(threadSessions);
  const nativeUsageTarget = accountUsageTarget(
    profiles.find(
      (profile) =>
        profile.id === selectedAgent?.profileId &&
        profile.deviceId === selectedAgent?.deviceId,
    ),
    devices,
  );
  const latestSessionEvents = threadSessions.at(-1)?.events;
  const observedAccountUsage = useMemo(
    () =>
      nativeUsageTarget
        ? undefined
        : latestObservedAccountUsage(latestSessionEvents),
    [nativeUsageTarget, latestSessionEvents],
  );

  // The device's owner, unless they turned it off, opens its files outside
  // the workspace from answers; nobody else does.
  const contextWorkspace = useMemo(
    () =>
      workspace &&
      device?.owned &&
      !device.outsideFilesOff &&
      device.id === workspace.deviceId
        ? {
            ...workspace,
            deviceFiles: { deviceId: device.id, deviceLabel: device.label },
          }
        : workspace,
    [device, workspace],
  );
  const contextCard = useStableValue(
    useMemo(
      () =>
        chatContextCardForSessions(
          contextSessions,
          subagentsBySession,
          contextWorkspace,
        ),
      // The timer labels are written in the viewer's language.
      [
        contextSessions,
        subagentsBySession,
        contextWorkspace,
        activeI18n.language,
      ],
    ),
  );
  const backgroundWork = useMemo(
    () => runningBackgroundWork(contextCard),
    [contextCard],
  );
  const schedule = useMemo(
    () => liveThreadSchedule(threadSessions),
    [threadSessions],
  );
  const scheduleWakes = useMemo(
    () => threadScheduleWakes(threadSessions),
    [threadSessions],
  );

  const selectedId = selectedThread?.id ?? selectedChat?.id ?? "";
  const selectionRef = useRef({ workspaceId, selectedId });
  selectionRef.current = { workspaceId, selectedId };
  const list = useChatListItems({
    active,
    nativeChats: sortedNativeChats,
    devices,
    namedSessions,
    notify,
    onSelectChat: (chatId) => void emit({ chatId, type: "chat.selected" }),
    selectedChat,
    selectedId,
    selectedThread,
    threads,
    workspaceId,
    viewerId,
  });
  const listTitles = list.titles;
  const linkOf = useCallback(
    (id: string) =>
      chatSessionLink(
        id,
        threads,
        (thread) => listTitles[thread.id]?.title || thread.title,
        namedSessions,
      ),
    [listTitles, namedSessions, threads, activeI18n.language],
  );
  // A handoff's names come from the sessions the chats hold (a created
  // session is its parent's child with the call's title) and the project
  // list; a session held only as a link was named by useSessionLinks.
  const handoffOf = useCallback(
    (handoff: TurnHandoff) => {
      const sessionsById = new Map(
        threads.flatMap((thread) =>
          thread.sessions.map((session) => [session.id, session] as const),
        ),
      );
      const lookups: TurnHandoffLookups = {
        session: (sessionId) => {
          const listed = sessionsById.get(sessionId);
          const link = linkOf(sessionId);
          if (!listed && !link) return undefined;
          return {
            title: link?.title ?? listed?.title,
            workspaceId: listed?.workspaceId ?? link?.workspaceId,
            status: listed?.status,
          };
        },
        childSession: (parentId, title, workspaceId) => {
          const child = [...sessionsById.values()]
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
          workspaces?.find((entry) => entry.id === workspaceId)?.name,
      };
      return viewHandoff(handoff, lookups);
    },
    [linkOf, threads, workspaces],
  );
  const messages = useMemo(
    () =>
      chatMessageItems(viewMessages, {
        agentActive,
        handoffOf,
        onTurnIntoIssue: issuesEnabled
          ? (source) => void emit({ source, type: "issue.draft.requested" })
          : undefined,
        senderOf: (sessionId) => sessionLinkView(sessionId, linkOf(sessionId)),
        // A member stops the call a steered message waits behind through
        // its Claude task, as the side panel stops a background task.
        stopTask:
          deviceOnline && !workspaceDenial(workspace, "member")
            ? (sessionId, taskId) =>
                stopBackgroundTask(sessionId, taskId).then(() => undefined)
            : undefined,
      }),
    [
      agentActive,
      deviceOnline,
      emit,
      handoffOf,
      linkOf,
      viewMessages,
      workspace,
    ],
  );
  // The side panel links the session that started the open chat.
  const parentSessionId = selectedThread?.sessions[0]?.parentSessionId;
  const parentLink = parentSessionId ? linkOf(parentSessionId) : undefined;
  const panelCard = useMemo(
    () =>
      contextCard && parentSessionId
        ? {
            ...contextCard,
            startedBy: sessionLinkView(parentSessionId, parentLink),
          }
        : contextCard,
    [
      contextCard,
      parentSessionId,
      parentLink?.sessionId,
      parentLink?.title,
      parentLink?.workspaceId,
    ],
  );
  const historyRow = useMemo(
    () => (
      <ChatTranscriptHistory
        onLoadEarlier={history.loadEarlier}
        onRetry={transcript.retry}
        state={history.state}
      />
    ),
    [history.loadEarlier, history.state, transcript.retry],
  );

  const notices = selectedChatNotices({
    ...selection,
    linked: linkedForNotice,
    following: followingLinkedChat,
    selectedChat,
    selectedChatId,
    showChats: () => void emit({ chatId: "", type: "chat.selected" }),
    workspaces,
  });

  const archivedRows = archivedChatRows(
    archive.rows.chats,
    archive.rows.sessions,
    archive.restored,
    list.titles,
  );
  const selectedArchive =
    archive.sessions.find((item) => item.id === selectedId) ??
    archive.chats.find((item) => item.id === selectedId) ??
    selectedThread?.sessions.find((item) => item.archivedAt) ??
    (selectedChat?.archivedAt ? selectedChat : undefined);
  const isArchived =
    archive.hidden.has(selectedId) ||
    Boolean(selectedArchive?.archivedAt && !archive.restored.has(selectedId));
  const archiveChat = async (input: {
    chatIds?: string[];
    groupId?: string;
    expectedChatIds?: string[];
    selectionAfterArchive?: string;
  }) => {
    const { selectionAfterArchive, ...request } = input;
    const result = await archive.change(request);
    groupMembers.refresh();
    if (result?.archived.includes(selectedId)) {
      const index = list.chats.findIndex((chat) => chat.id === selectedId);
      const next = [
        ...list.chats.slice(index + 1),
        ...list.chats.slice(0, index).reverse(),
      ].find(
        (chat) =>
          !result.archived.includes(chat.id) && !archive.hidden.has(chat.id),
      );
      await emit({
        type: "chat.selected",
        chatId: selectionAfterArchive ?? next?.id ?? "",
      });
    }
  };
  // Moving to another device: nothing starts there until it is switched over.
  const pausedReason = migrationPauseReason(workspace);
  const sidebarChats = useStableValue(
    list.chats.filter((chat) => !archive.hidden.has(chat.id)),
    workspaceId,
  );
  if (archivedView)
    return (
      <ArchivedChatsView
        key={workspaceId}
        workspaceId={workspaceId}
        chats={archivedRows}
        busy={archive.busy}
        error={archive.error}
        readOnly={Boolean(workspaceDenial(workspace, "member"))}
        onUnarchive={(ids) =>
          archive.change({ chatIds: ids }, true).then((result) => {
            groupMembers.refresh();
            return result;
          })
        }
        onRetry={archive.refresh}
      />
    );

  return (
    <>
      <ChatSurface
        workspaceChatRead={
          visibleWorkspaceChat
            ? { sessionId: visibleWorkspaceChat.id, revision: displayedAnswer }
            : undefined
        }
        embedded={embedded}
        tracking={
          active &&
          !embedded &&
          !isArchived &&
          !workspaceDenial(workspace, "member") &&
          chatForTracking?.source === "chat" &&
          !chatForTracking.parentSessionId &&
          !chatForTracking.issueId &&
          !chatForTracking.role
            ? {
                sessionId: chatForTracking.id,
                title: chatForTracking.title ?? "",
              }
            : undefined
        }
        archiveCount={archive.count ?? 0}
        onArchive={archiveChat}
        archiveToast={
          archive.undo
            ? {
                id: archive.undo.batchId,
                count: archive.undo.archived.length,
                busy: archive.busy,
                onUndo: () =>
                  archive
                    .change({ batchId: archive.undo?.batchId }, true)
                    .then(() => undefined),
              }
            : undefined
        }
        archiveBanner={
          isArchived && selectedArchive ? (
            <ChatArchiveBanner
              key={selectedId}
              chat={selectedArchive}
              workspaceId={workspaceId}
              busy={archive.busy}
              readOnly={Boolean(workspaceDenial(workspace, "member"))}
              onRefresh={archive.refresh}
              onUnarchive={() =>
                archive.change({ chatIds: [selectedId] }, true)
              }
            />
          ) : undefined
        }
        readOnlyReason={workspaceDenial(workspace, "member")}
        channelWorkspace={Boolean(workspace?.channelId)}
        selectedChatId={selectedChatId}
        pendingCounts={pendingCounts}
        groupMemberCounts={groupMembers.counts}
        groupMemberLoading={groupMembers.loading}
        groupMemberLoaded={groupMembers.loaded}
        groupMemberExhausted={groupMembers.exhausted}
        onLoadGroupMembers={groupMembers.load}
        threadAttention={threadAttention}
        threadNotice={
          embedded && notices.thread && selection.linked.state !== "failed"
            ? { ...notices.thread, action: undefined }
            : notices.thread
        }
        onChatsDeleted={async (ids) => {
          ids.forEach((id) => {
            const key = conversationStorageKey(
              conversationStoragePrefixes.chat,
              `${workspaceId}:${id}`,
            );
            if (key) forgetConversation(key);
          });
          if (selectionRef.current.workspaceId !== workspaceId) return;
          if (ids.includes(selectionRef.current.selectedId)) {
            chatSend.clearActiveSession();
            setChatDetail(undefined);
            await emit({ chatId: "", type: "chat.selected" });
          }
        }}
        workspaceId={workspaceId}
        agentActive={agentActive}
        agentActiveSessionId={activeSession?.id}
        waitingChildCount={
          (selectedThread
            ? latestThreadSession(selectedThread)?.waitingChildCount
            : 0) ?? 0
        }
        agentOptions={agentOptions}
        agentPickerActions={[...connectionSetups.actions, ...readinessActions]}
        attachmentUploading={attachments.uploading}
        attachments={attachments.attachments}
        chats={sidebarChats}
        chatTitle={
          list.titles[selectedId]?.title ||
          selectedThread?.title ||
          selectedChat?.title ||
          notices.linked?.title ||
          (workspace?.channelId ? workspace.name : i18n.t("chat:list.newChat"))
        }
        accountUsage={nativeUsageTarget}
        observedAccountUsage={observedAccountUsage}
        usageCompletion={threadSessions
          .map((session) => `${session.id}:${session.status}`)
          .join("|")}
        contextCard={notices.linked ? undefined : panelCard}
        history={historyRow}
        onReachHistoryStart={history.loadEarlier}
        onSeekMessage={seekMessage}
        missingMessageId={history.state.missingMessage}
        onMessageMissing={messageMissing}
        onContextPanelVisibleChange={setContextPanelVisible}
        onRetrySubagents={subagents.failed ? subagents.retry : undefined}
        backgroundWork={backgroundWork}
        schedule={schedule}
        scheduleWakes={scheduleWakes}
        claudeEffort={claudeEffort}
        claudePermissionMode={claudePermissionMode}
        codexApprovalPolicy={codexApprovalPolicy}
        antigravityEffort={antigravityEffort}
        antigravityPermissionMode={antigravityPermissionMode}
        onAntigravityPermissionModeChange={(value) =>
          updateOverride({ antigravityPermissionMode: value })
        }
        onAntigravityEffortChange={(value) =>
          updateOverride({ antigravityEffort: value })
        }
        codexReasoningEffort={codexReasoningEffort}
        codexSandboxMode={codexSandboxMode}
        codexSpeed={codexSpeed}
        modelLoading={modelLoading}
        modelOptions={modelOptions}
        modelLoadFailed={modelLoadFailed}
        modelValue={modelValue}
        messages={messages}
        slashSkills={composerSlashItems(slashSkills, selectedAgent?.provider)}
        onAgentChange={selectAgent}
        onAttachmentsAdd={(files) => void attachments.add(files)}
        onAttachmentRemove={attachments.remove}
        onAttachmentsRestore={attachments.restore}
        onCancelActive={chatSend.cancel}
        offlineDevice={
          awaitedDevice && activeSession
            ? {
                label: awaitedDevice.label,
                waitingSessionId: activeSession.id,
              }
            : deviceOnline
              ? undefined
              : {
                  label: device?.label || i18n.t("chat:thread.deviceFallback"),
                }
        }
        onClaudeEffortChange={(value) =>
          updateOverride({ claudeEffort: value })
        }
        onClaudePermissionModeChange={(value) =>
          updateOverride({ claudePermissionMode: value })
        }
        onCodexApprovalPolicyChange={(value) =>
          updateOverride({ codexApprovalPolicy: value })
        }
        onCodexReasoningEffortChange={(value) =>
          updateOverride({ codexReasoningEffort: value })
        }
        onCodexSandboxModeChange={(value) =>
          updateOverride({ codexSandboxMode: value })
        }
        onCodexSpeedChange={(value) => updateOverride({ codexSpeed: value })}
        onModelChange={(value) => updateOverride({ model: value })}
        onNewChat={() => {
          attachments.clear();
          void emit({ chatId: "", type: "chat.selected" });
        }}
        onResetControls={resetOverride}
        onRetryModels={retryModels}
        onSend={chatSend.send}
        onSteer={chatSend.steer}
        queue={queue}
        selectedAgentId={selectedAgent?.id ?? ""}
        // Offline, a message waits for the device: only a missing agent, or
        // an unready one on an online device, keeps it from being sent.
        sendDisabled={
          !!pausedReason ||
          !selectedAgent ||
          (deviceOnline && selectedAgent.status !== "healthy")
        }
        newChatDisabledReason={pausedReason}
        sendDisabledReason={
          pausedReason
            ? pausedReason
            : !deviceOnline
              ? undefined // ChatDeviceNote already explains the offline device.
              : !selectedAgent
                ? selectedAgentMissing
                  ? i18n.t("agents:picker.chatAgentGone")
                  : undefined
                : selectedAgent.status === "healthy"
                  ? undefined
                  : selectedAgent.status === "unavailable" &&
                      selectedAgent.statusDetail
                    ? i18n.t("agents:picker.unavailableBecause", {
                        reason: selectedAgent.statusDetail,
                      })
                    : shortUnavailableReason(
                        selectedAgent.status,
                        selectedAgent.statusDetail,
                      )
        }
        sending={chatSend.submitting}
        threadKey={conversationThreadKey}
      />
      {connectionSetups.dialog}
    </>
  );
}
