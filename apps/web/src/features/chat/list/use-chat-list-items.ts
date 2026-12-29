import { updateWorkspaceChatRead } from "../../../api";
import { useWorkspaceChatReads } from "./use-workspace-chat-reads";
import type { ToastTone } from "../../../components/ui/toast";
import { useEffect } from "react";
import {
  sessionSources,
  type ChatThread,
  type DeviceProjection,
} from "@bd777/foundry-protocol";
import { deviceAwaitedBy } from "../../../lib/device-wait";
import { isSessionLive, isSessionWorking } from "../../../lib/session-status";
import { chatUpdateTime, latestChatTime } from "../chat-time";
import {
  agentSessionTerminalError,
  chatStartedByLabel,
  latestThreadSession,
} from "../thread/chat-model";
import { liveThreadSchedule } from "../context/chat-schedule-model";
import { isPrivateThread } from "../session/private-chat";
import {
  channelSessionMeta,
  channelSessionTitle,
  type NamedSessions,
} from "../session/chat-session-model";
import {
  chatIsUnread,
  chatListStatus,
  threadAnswerRevision,
} from "./chat-list-state";
import type { ChatSessionThread } from "../chat-types";
import type { ChatListItem } from "../chat-surface-types";
import { useStableValue } from "../use-stable-value";
import { retainChatLayouts } from "./use-chat-layout";
import {
  useChatReadState,
  useChatTitles,
  useUnreadTabMarker,
} from "./use-chat-list-state";

/**
 * The chat list's rows: the workspace's session chats, then the native
 * chats no Foundry session owns, with their titles, read state and menu
 * actions. `chats` keeps its identity while what the list shows is unchanged.
 */
export function useChatListItems({
  active,
  marksTab = true,
  nativeChats,
  devices,
  namedSessions,
  notify,
  onSelectChat,
  selectedChat,
  selectedId,
  selectedThread,
  threads,
  viewerId,
  workspaceId,
}: {
  active: boolean;
  /** The selected chat's unread answer marks the browser tab. */
  marksTab?: boolean;
  /** The workspace's native chats, in list order. */
  nativeChats: readonly ChatThread[];
  /** Names the offline device a chat's queued session waits for. */
  devices: readonly DeviceProjection[];
  /** The server's names for sessions that started chats the list lacks. */
  namedSessions?: NamedSessions;
  notify: (message: string, tone?: ToastTone) => void;
  onSelectChat: (chatId: string) => void;
  selectedChat?: ChatThread;
  selectedId: string;
  selectedThread?: ChatSessionThread;
  threads: readonly ChatSessionThread[];
  viewerId?: string;
  workspaceId: string;
}): {
  chats: ChatListItem[];
  titles: ReturnType<typeof useChatTitles>["titles"];
} {
  const titleState = useChatTitles(workspaceId, active, notify);
  // The chat list's layout stays current between its visits: no read then.
  useEffect(() => retainChatLayouts(), []);
  const selectedAnswer = selectedThread
    ? threadAnswerRevision(selectedThread.sessions)
    : (selectedChat?.answerRevision ?? "");
  const readState = useChatReadState(
    workspaceId,
    active,
    selectedId,
    selectedAnswer,
  );
  const sharedReads = useWorkspaceChatReads(workspaceId, active);
  const menuActions = (id: string, sessionId?: string) => ({
    onRename: (title: string) => titleState.rename(id, title),
    onAutoRename: () => titleState.recap(id),
    onMarkUnread: () => {
      if (!sessionId) {
        readState.markUnread(id);
        return;
      }
      void updateWorkspaceChatRead(sessionId, { unread: true }).catch(() => {
        readState.markUnread(id);
      });
    },
    onNotify: notify,
    renaming: ["queued", "running"].includes(
      titleState.titles[id]?.generationStatus ?? "",
    ),
  });

  const threadTitle = (thread: ChatSessionThread) =>
    titleState.titles[thread.id]?.title || thread.title;
  const sessionChats = threads.map((thread) => {
    const latest = latestThreadSession(thread);
    const title = threadTitle(thread);
    const channelTitle = channelSessionTitle(title, latest?.channelOrigin);
    const terminalError = latest
      ? agentSessionTerminalError(latest)
      : undefined;
    const answer = threadAnswerRevision(thread.sessions);
    const privateChat = isPrivateThread(thread.sessions);
    const chat =
      !privateChat &&
      latest?.source === "chat" &&
      viewerId &&
      latest.createdByUserId === viewerId &&
      !latest.channelOrigin &&
      !latest.parentSessionId &&
      !latest.role &&
      !latest.issueId
        ? latest
        : undefined;
    const unread =
      chat && sharedReads
        ? chatIsUnread(sharedReads[chat.id], chat.answerRevision ?? "")
        : readState.unread(thread.id, answer);
    const awaitedDevice = deviceAwaitedBy(latest, devices);
    return {
      ...menuActions(thread.id, chat?.id),
      id: thread.id,
      archiveBlocked: thread.sessions.some(isSessionLive),
      issueOwned: thread.sessions.some(
        (session) =>
          Boolean(session.issueId) ||
          ["issue_execution", "issue_clarification", "personal_agent"].includes(
            session.role ?? "",
          ) ||
          session.source === sessionSources.verification,
      ),
      onSelect: () => {
        readState.read(thread.id, answer);
        onSelectChat(thread.id);
      },
      onRead: () => readState.read(thread.id, answer),
      runtime: latest?.provider ?? thread.sessions[0]?.provider,
      selected: thread.id === selectedThread?.id,
      title: channelTitle ?? title,
      activityAt: latest?.activityAt,
      updateTime: chatUpdateTime(
        latest?.activityAt ??
          latestChatTime([
            ...thread.sessions.flatMap((session) => [
              session.startedAt,
              session.completedAt,
            ]),
          ]),
      ),
      status: awaitedDevice
        ? ("waiting" as const)
        : chatListStatus(
            thread.sessions.some(isSessionWorking),
            Boolean(terminalError || latest?.status === "failed"),
            unread,
            latest?.status === "blocked",
          ),
      blocked: latest?.status === "blocked",
      blockedReason: latest?.blockedReason,
      waitingFor: awaitedDevice?.label,
      scheduled: Boolean(liveThreadSchedule(thread.sessions)),
      startedBy: chatStartedByLabel(
        thread.sessions[0],
        threads,
        threadTitle,
        namedSessions,
      ),
      channelOrigin: latest?.channelOrigin,
      channelMeta: channelSessionMeta(latest?.channelOrigin, !channelTitle),
      unread,
      waitingChildCount: latest?.waitingChildCount ?? 0,
      foundrySessionId: latest?.id ?? thread.id,
      nativeSessionId: latest?.nativeSessionId,
      private: privateChat || undefined,
    };
  });
  // The server lists only native chats no Foundry session owns.
  const nativeChatRows = nativeChats.map((chat) => ({
    ...menuActions(chat.id),
    id: chat.id,
    archiveBlocked: isSessionLive(chat),
    onSelect: () => {
      readState.read(chat.id, chat.answerRevision ?? "");
      onSelectChat(chat.id);
    },
    runtime: chat.provider,
    selected: chat.id === selectedChat?.id && !selectedThread,
    title: titleState.titles[chat.id]?.title || chat.title,
    activityAt: chat.updatedAt,
    updateTime: chatUpdateTime(chat.updatedAt),
    status: chatListStatus(
      isSessionLive(chat),
      chat.status === "failed",
      readState.unread(chat.id, chat.answerRevision ?? ""),
      chat.status === "blocked",
    ),
    blocked: chat.status === "blocked",
    unread: readState.unread(chat.id, chat.answerRevision ?? ""),
    waitingChildCount: 0,
    foundrySessionId: chat.id,
    nativeSessionId: chat.nativeSessionId,
  }));
  // What the list shows rarely changes while a transcript streams; then it
  // keeps its identity and the list does not render again.
  const chats = useStableValue(
    [...sessionChats, ...nativeChatRows],
    threads.map((thread) => threadAnswerRevision(thread.sessions)).join("\n"),
  );
  useUnreadTabMarker(chats, marksTab ? selectedId : "");
  return { chats, titles: titleState.titles };
}
