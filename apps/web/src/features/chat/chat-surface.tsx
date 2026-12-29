import { narrowLayoutQuery } from "../../lib/layout-breakpoint";
import { useMediaQuery } from "./use-media-query";
import { useOpenedWorkspaceChat } from "./list/use-workspace-chat-reads";
import { Alert } from "../../components/ui/alert";
import { ChatArchiveFeedback } from "./archive/chat-archive-feedback";
import { childChats } from "./context/child-chats";
import { sidebarWorkCounts } from "./context/chat-work-state";
import { SideChatHeader } from "./side-chat-header";
import { useSideChat } from "./use-side-chat";
import { useStableValue } from "./use-stable-value";
import { ChatItemTracking } from "../../components/conversation/chat-item-tracking";
import { ChatThreadHeader } from "./chat-thread-header";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImagePreview } from "../../components/conversation/local-image";
import type { ChatSurfaceProps } from "./chat-surface-types";
import { ChatContextCard } from "./context/chat-context-card";
import { ChatDetailPanel } from "./detail/chat-detail-panel";
import {
  ChatScreen,
  ChatThread,
} from "../../components/conversation/conversation-frame";
import { ChatDetailSplitPane } from "../../components/conversation/chat-detail-split-pane";
import { Conversation } from "../../components/conversation/conversation";
import { chatMessageNamed } from "../../components/conversation/chat-turn-navigation";
import { conversationStoragePrefixes } from "../../components/conversation/conversation-storage";
import type { ParsedImageTag } from "../../components/conversation/conversation-types";
import { chatComposer } from "./composer/chat-surface-composer";
import { ChatSidebar } from "./list/chat-thread-view";
import {
  ChatDeviceNote,
  ChatPrivateNote,
  ChatReadOnlyNotice,
  ChatWorkCountNote,
  ChatWorkNote,
} from "./thread/chat-thread-notices";
import { useChatContextPanel } from "./context/use-chat-context-panel";
import { useChatDocumentTitle } from "./use-chat-document-title";
import { useOnlyMine } from "./thread/only-mine";
import { useSessionWork } from "./context/use-session-work";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import { cn } from "../../lib/cn";
import { waitingChildWorkIds } from "./waiting-children-status";

export type {
  ChatAgentOption,
  ChatListItem,
  ChatMessageItem,
  ChatSurfaceProps,
} from "./chat-surface-types";

/*
 * The context card floats inset from the header and the bottom edge; the
 * card keeps its content height and the rail scrolls it as a whole. The
 * card's ring and shadow lie outside its box and a scrolling rail clips
 * whatever crosses its padding edge, so the rail leaves room on every side
 * (4px on the left, where the thread's own edge is). Below 1360px it is a
 * card over the conversation, shown by `data-open`, and clips nothing.
 */
const contextRailClass = cn(
  "min-h-0 w-[310px] min-w-0 flex-none overflow-y-auto pt-4.5 pr-4.5 pb-5 pl-1",
  "max-[1360px]:absolute max-[1360px]:top-3 max-[1360px]:right-3 max-[1360px]:bottom-3 max-[1360px]:z-8",
  "max-[1360px]:w-[min(320px,calc(100%-24px))] max-[1360px]:origin-top-right max-[1360px]:translate-x-3 max-[1360px]:scale-[0.985]",
  "max-[1360px]:invisible max-[1360px]:overflow-visible max-[1360px]:p-0 max-[1360px]:opacity-0 max-[1360px]:pointer-events-none",
  "max-[1360px]:[transition:opacity_0.16s_ease,translate_0.2s_ease,scale_0.2s_ease,visibility_0s_linear_0.2s]",
  "max-[1360px]:data-[open=true]:visible max-[1360px]:data-[open=true]:translate-x-0 max-[1360px]:data-[open=true]:scale-100",
  "max-[1360px]:data-[open=true]:opacity-100 max-[1360px]:data-[open=true]:pointer-events-auto max-[1360px]:data-[open=true]:[transition-delay:0s]",
);

/** Beside another chat there is no room for a rail: always the card over the thread. */
const sideContextRailClass = cn(
  "absolute top-3 right-3 bottom-3 z-8 min-h-0 w-[min(320px,calc(100%-24px))] min-w-0",
  "data-[open=false]:hidden",
);

/** Chat navigation and inspector only; Conversation owns the complete interaction. */
export function ChatSurface(props: ChatSurfaceProps) {
  const {
    workspaceId,
    onChatsDeleted,
    chats,
    embedded,
    chatTitle,
    contextCard,
    onNewChat,
    threadKey,
  } = props;
  const { t } = useTranslation("chat");
  const side = embedded?.side;
  // Narrow screens show one pane at a time: the list, or the open chat.
  const [narrowPane, setNarrowPane] = useState<"list" | "thread">(
    props.selectedChatId ? "thread" : "list",
  );
  useEffect(() => {
    if (props.selectedChatId) setNarrowPane("thread");
  }, [props.selectedChatId]);
  const narrow = useMediaQuery(narrowLayoutQuery());
  useOpenedWorkspaceChat(
    props.workspaceChatRead?.sessionId ?? "",
    props.workspaceChatRead?.revision ?? "",
    Boolean(embedded) || !narrow || narrowPane === "thread",
  );
  const { pendingCounts } = props;
  const listChats = useMemo(
    () =>
      chats.map((chat) => ({
        ...chat,
        pendingCount:
          pendingCounts?.[chat.foundrySessionId || chat.id] ?? undefined,
        onSelect: () => {
          setNarrowPane("thread");
          chat.onSelect();
        },
      })),
    [chats, pendingCounts],
  );
  // A link to one of the chat's messages (?message=, see
  // navigateToChatMessage): the transcript scrolls to it, then it is dropped.
  const [focusMessageId, setFocusMessageId] = useState(() =>
    embedded ? (embedded.messageId ?? "") : readPageQuery("message"),
  );
  useEffect(() => {
    if (embedded) return;
    const read = () => setFocusMessageId(readPageQuery("message"));
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, [embedded]);
  const messageFocused = useCallback(() => {
    if (!embedded) replacePageQuery({ message: "" });
    setFocusMessageId("");
  }, [embedded]);
  // One the transcript has not loaded is read back to; one the chat no
  // longer holds is said so, and the link's request ends.
  const { messages, missingMessageId, onMessageMissing, onSeekMessage } = props;
  useEffect(() => {
    if (!focusMessageId) return;
    if (messages.some((message) => chatMessageNamed(message, focusMessageId)))
      return;
    if (missingMessageId === focusMessageId) {
      onMessageMissing?.();
      messageFocused();
      return;
    }
    onSeekMessage?.(focusMessageId);
  }, [
    focusMessageId,
    messageFocused,
    messages,
    missingMessageId,
    onMessageMissing,
    onSeekMessage,
  ]);
  const [previewImage, setPreviewImage] = useState<ParsedImageTag>();
  const [draftResetKey, setDraftResetKey] = useState(0);
  const panel = useChatContextPanel(props, !side);
  const { detail } = panel;
  const work = useSessionWork(contextCard?.status?.sessionId);
  const workCounts = sidebarWorkCounts(work.list?.items ?? []);
  const waitingChildIds = useMemo(
    () => waitingChildWorkIds(work.list?.items ?? []),
    [work.list],
  );
  // The agent continues on its own after background work: its note shows
  // even where the session's work list would stand alone.
  const continuing = Boolean(
    panel.backgroundNote && props.backgroundWork?.continuation,
  );
  // Commands count once the agent answered: until then they are its turn's.
  const backgroundTasks = props.agentActive
    ? 0
    : (props.backgroundWork?.taskIds.length ?? 0);
  const workNotice =
    workCounts.timers || workCounts.agents || backgroundTasks ? (
      <ChatWorkCountNote
        agents={workCounts.agents}
        tasks={backgroundTasks}
        onOpen={panel.toggle}
        timers={workCounts.timers}
      />
    ) : undefined;
  // The sessions this chat started: listed in its panel, opened beside it,
  // and the turns they start are compact in its transcript.
  const children = useMemo(
    () => childChats(work.list?.items ?? [], listChats),
    [listChats, work.list],
  );
  const childSessionIds = useStableValue(
    useMemo(
      () => new Set(children.map((child) => child.sessionId)),
      [children],
    ),
    children
      .map((child) => child.sessionId)
      .sort()
      .join("\n"),
  );
  // The list is live; the session's own count is as old as its last read.
  const waitingChildCount =
    props.renderSideChat && work.list
      ? children.filter((child) => child.active).length
      : (props.waitingChildCount ?? 0);
  const sideChat = useSideChat({ children, chats: listChats, threadKey });
  useChatDocumentTitle(
    !side,
    !threadKey.endsWith(":new") && typeof chatTitle === "string"
      ? chatTitle
      : "",
    Boolean(props.agentActive),
    Boolean(
      props.backgroundWork?.taskIds.length ||
      props.backgroundWork?.subagentIds.length ||
      props.backgroundWork?.timerRun ||
      props.backgroundWork?.continuation,
    ),
    waitingChildCount,
  );
  // Stable, so the memoized chat list does not render for transcript events.
  const latestCallbacks = useRef({
    onChatsDeleted,
    onNewChat,
    onArchive: props.onArchive,
    onFinishPrivateChat: props.onFinishPrivateChat,
  });
  latestCallbacks.current = {
    onChatsDeleted,
    onNewChat,
    onArchive: props.onArchive,
    onFinishPrivateChat: props.onFinishPrivateChat,
  };
  const handleNewChat = useCallback(() => {
    setDraftResetKey((value) => value + 1);
    setNarrowPane("thread");
    latestCallbacks.current.onNewChat();
  }, []);
  const handleChatsDeleted = useCallback(
    (ids: string[]) =>
      latestCallbacks.current.onChatsDeleted?.(ids) ?? Promise.resolve(),
    [],
  );
  const handleArchive = useCallback<NonNullable<ChatSurfaceProps["onArchive"]>>(
    (input) => latestCallbacks.current.onArchive?.(input) ?? Promise.resolve(),
    [],
  );
  const handleFinishPrivateChat = useCallback<
    NonNullable<ChatSurfaceProps["onFinishPrivateChat"]>
  >(
    (chat, returnFocusTo) =>
      latestCallbacks.current.onFinishPrivateChat?.(chat, returnFocusTo),
    [],
  );
  const showList = () => setNarrowPane("list");
  const runNotice = props.offlineDevice ? (
    <>
      <ChatDeviceNote
        device={props.offlineDevice.label}
        onCancel={
          props.offlineDevice.waitingSessionId && props.onCancelActive
            ? () =>
                props.onCancelActive?.(props.offlineDevice?.waitingSessionId)
            : undefined
        }
      />
      {workNotice}
    </>
  ) : work.list && !continuing ? (
    workNotice
  ) : panel.backgroundNote || panel.schedule ? (
    <>
      <ChatWorkNote
        backgroundNote={panel.backgroundNote}
        onRevealBackgroundWork={panel.revealBackgroundWork}
        onRevealTimers={panel.revealTimers}
        schedule={panel.schedule}
        wakes={props.scheduleWakes}
      />
      {workNotice}
    </>
  ) : undefined;
  const [onlyMine, setOnlyMine] = useOnlyMine();
  const [hiddenTurns, setHiddenTurns] = useState(0);
  return (
    <ChatScreen className="group/chat" data-narrow-pane={narrowPane}>
      <ChatArchiveFeedback archiveToast={props.archiveToast} />
      <div className="flex min-h-0 min-w-0 flex-1 data-[list-resizing=true]:cursor-col-resize data-[list-resizing=true]:select-none max-sidebar:flex-col">
        {embedded ? null : (
          <ChatSidebar
            onChatsDeleted={handleChatsDeleted}
            archiveCount={props.archiveCount}
            onArchive={props.onArchive ? handleArchive : undefined}
            onFinishPrivateChat={
              props.onFinishPrivateChat ? handleFinishPrivateChat : undefined
            }
            key={workspaceId}
            workspaceId={workspaceId}
            chats={listChats}
            groupMemberCounts={props.groupMemberCounts}
            groupMemberLoading={props.groupMemberLoading}
            groupMemberLoaded={props.groupMemberLoaded}
            groupMemberExhausted={props.groupMemberExhausted}
            onLoadGroupMembers={props.onLoadGroupMembers}
            onNewChat={handleNewChat}
            newChatDisabledReason={props.newChatDisabledReason}
            readOnly={Boolean(props.readOnlyReason)}
            channelWorkspace={props.channelWorkspace}
          />
        )}

        <ChatThread
          className={
            embedded
              ? undefined
              : "max-sidebar:group-data-[narrow-pane=list]/chat:hidden"
          }
        >
          {side ? (
            <SideChatHeader
              contextOpen={contextCard ? panel.open : undefined}
              host={side}
              onToggleContext={panel.toggle}
              title={chatTitle}
            />
          ) : (
            <ChatThreadHeader
              tracking={
                props.tracking ? (
                  <ChatItemTracking
                    key={props.tracking.sessionId}
                    {...props.tracking}
                  />
                ) : undefined
              }
              goal={contextCard?.goal}
              privateChat={props.privateChat}
              hiddenTurns={hiddenTurns}
              onlyMine={onlyMine}
              onOnlyMineChange={setOnlyMine}
              contextOpen={contextCard ? panel.open : undefined}
              onBack={embedded ? undefined : showList}
              onRevealWaitingChildren={
                contextCard
                  ? () => panel.revealRows(waitingChildIds)
                  : undefined
              }
              onToggleContext={panel.toggle}
              title={chatTitle}
              waitingChildCount={waitingChildCount}
            />
          )}
          <ChatDetailSplitPane
            detail={
              panel.liveSelection ? (
                <ChatDetailPanel
                  canControl={
                    !props.readOnlyReason &&
                    !props.threadNotice &&
                    !props.archiveBanner
                  }
                  error={detail.error}
                  onRetry={detail.retry}
                  retrying={detail.retrying}
                  file={detail.file}
                  loading={detail.loading}
                  onClose={detail.close}
                  onImagePreview={setPreviewImage}
                  selection={panel.liveSelection}
                  transcript={detail.transcript}
                />
              ) : sideChat.child && props.renderSideChat ? (
                props.renderSideChat({
                  children,
                  onClose: sideChat.close,
                  onOpenAlone: sideChat.openAlone,
                  onSelect: sideChat.open,
                  sessionId: sideChat.child.sessionId,
                  title: sideChat.child.title,
                })
              ) : undefined
            }
            detailLabel={
              detail.selection?.label ??
              sideChat.child?.title ??
              t("detail.label")
            }
          >
            <Conversation
              focusMessageId={focusMessageId}
              onMessageFocused={messageFocused}
              fileActions={contextCard ? panel.fileActions : undefined}
              history={props.history}
              onReachHistoryStart={props.onReachHistoryStart}
              threadKey={props.threadKey}
              messages={props.messages}
              onlyMine={onlyMine}
              onHiddenTurnsChange={setHiddenTurns}
              childSessionIds={childSessionIds}
              attention={props.threadAttention}
              active={props.agentActive}
              activeExecutionId={props.agentActiveSessionId}
              sending={props.sending}
              disabled={props.sendDisabled}
              disabledReason={props.sendDisabledReason}
              draftResetKey={draftResetKey}
              storageKeyPrefix={conversationStoragePrefixes.chat}
              onSend={props.onSend}
              onSteer={props.onSteer}
              serverQueue={props.queue}
              onStop={props.onCancelActive}
              attachments={props.attachments}
              attachmentUploading={props.attachmentUploading}
              onAttachmentsAdd={props.onAttachmentsAdd}
              onAttachmentRemove={props.onAttachmentRemove}
              onAttachmentsRestore={props.onAttachmentsRestore}
              onImagePreview={setPreviewImage}
              notice={
                props.privateDraft?.on ? (
                  <>
                    <ChatPrivateNote />
                    {runNotice}
                  </>
                ) : (
                  runNotice
                )
              }
              readOnly={
                props.archiveBanner ? (
                  props.archiveBanner
                ) : props.readOnlyReason || props.threadNotice ? (
                  <ChatReadOnlyNotice
                    onShowList={embedded ? undefined : showList}
                    readOnlyReason={props.readOnlyReason}
                    threadNotice={props.threadNotice}
                  />
                ) : props.channelWorkspace && !props.selectedChatId ? (
                  <Alert title={t("channelGroups.selectTitle")}>
                    {t("channelGroups.selectBody")}
                  </Alert>
                ) : undefined
              }
              composer={chatComposer(props)}
            />

            {contextCard && !detail.selection && !sideChat.child ? (
              <div
                className={side ? sideContextRailClass : contextRailClass}
                data-open={panel.open ? "true" : "false"}
              >
                <ChatContextCard
                  childChats={props.renderSideChat ? children : undefined}
                  onOpenChildChat={sideChat.open}
                  floating={Boolean(side)}
                  accountUsage={props.accountUsage}
                  observedAccountUsage={props.observedAccountUsage}
                  usageCompletion={props.usageCompletion}
                  work={work}
                  canControl={
                    !props.readOnlyReason &&
                    !props.threadNotice &&
                    !props.archiveBanner
                  }
                  chatKey={threadKey}
                  data={contextCard}
                  onClearTurnFilter={panel.clearTurnFilter}
                  onClose={panel.close}
                  onRetrySubagents={props.onRetrySubagents}
                  onSelect={detail.setSelection}
                  reveal={panel.reveal}
                  turnFilter={panel.turnFilter}
                />
              </div>
            ) : null}
          </ChatDetailSplitPane>
        </ChatThread>
      </div>
      {previewImage ? (
        <ImagePreview
          image={previewImage}
          onClose={() => setPreviewImage(undefined)}
        />
      ) : null}
    </ChatScreen>
  );
}
