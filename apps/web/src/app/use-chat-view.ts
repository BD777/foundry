import type { ToastTone } from "../components/ui/toast";
import { createElement, useMemo, type ReactElement } from "react";
import {
  useChatFeature,
  type ChatFeatureEvent,
  type ChatSideHost,
} from "../features/chat";
import { PendingChatBar, useHeldOpenPendingItems } from "../features/pending";
import { workspaceComposerSkills } from "../components/conversation/composer-slash";
import {
  useRemovedChatSelection,
  withoutSessions,
  withSessionDetails,
} from "./loaded-foundry-data";
import { EmbeddedChat } from "./embedded-chat";
import { i18n } from "../i18n";
import type { AppLocation } from "./use-app-location";
import type { CurrentWorkspace } from "./use-current-workspace";
import type { WorkspaceData } from "./use-workspace-data";

export interface UseChatViewInput {
  current: CurrentWorkspace;
  draftFromSource: (source: string) => void;
  location: AppLocation;
  setNotice: (message: string, tone?: ToastTone) => void;
  workspaceData: WorkspaceData;
  /** The person's open requests per chat, from the shell's counts. */
  pendingCounts?: Readonly<Record<string, number>>;
  viewerId?: string;
}

/**
 * The Chats page. The chat feature lives for the whole app (its sessions
 * keep streaming while another page shows); the shell keeps the selected
 * chat and applies what the feature answered to the shared data.
 */
export function useChatView({
  current,
  draftFromSource,
  location: {
    activeView,
    chatView,
    selectedChatId,
    setSelectedChatId,
    selectChat,
  },
  setNotice,
  pendingCounts,
  viewerId,
  workspaceData: { apiState, applyAnswered, data, setData },
}: UseChatViewInput): ReactElement {
  async function handleChatFeatureEvent(
    event: ChatFeatureEvent,
  ): Promise<void> {
    if (event.type === "chat.selected") {
      selectChat(event.chatId);
      return;
    }
    if (event.type === "notice.requested") {
      setNotice(event.message, event.tone);
      return;
    }
    if (event.type === "issue.draft.requested") {
      draftFromSource(event.source);
      return;
    }
    if (event.type === "session.answered") {
      applyAnswered({
        type: "agent_session_created",
        payload: event.session,
      });
      return;
    }
    if (event.type === "sessions.deleted") {
      setData((shown) =>
        withoutSessions(shown, event.workspaceId, event.sessionIds),
      );
      return;
    }
    setData((shown) =>
      withSessionDetails(shown, event.workspaceId, event.sessions),
    );
  }

  const slashSkills = useMemo(() => workspaceComposerSkills(data), [data]);

  useRemovedChatSelection(data, selectedChatId, setSelectedChatId);
  // The chat bar shows the person's open items. While a chat has a request
  // (the shell's counts say so) the Chats page holds them, so a chat opens
  // with its bar; while none has, nothing is read.
  useHeldOpenPendingItems(
    activeView === "chats" &&
      Object.values(pendingCounts ?? {}).some((count) => count > 0),
  );
  const threadAttention =
    selectedChatId && pendingCounts?.[selectedChatId]
      ? createElement(PendingChatBar, { sessionId: selectedChatId })
      : undefined;

  const renderSideChat = (side: ChatSideHost) =>
    createElement(EmbeddedChat, {
      data,
      key: side.sessionId,
      loadFailedTitle: i18n.t("chat:childChats.loadFailed"),
      notify: setNotice,
      sessionId: side.sessionId,
      side,
      threadAttention: pendingCounts?.[side.sessionId]
        ? createElement(PendingChatBar, { sessionId: side.sessionId })
        : undefined,
      viewerId,
    });

  return useChatFeature({
    active: activeView === "chats",
    archivedView: chatView === "archived",
    agents: current.agents,
    nativeChats: data.chats,
    device: current.device,
    deviceOnline: current.deviceOnline,
    devices: data.devices,
    onEvent: handleChatFeatureEvent,
    profiles: data.agentProfiles,
    providerHealth: data.providerHealth,
    ready: apiState !== "loading",
    selectedChatId,
    sessions: current.sessions,
    slashSkills,
    workspace: data.workspace,
    workspaceId: data.workspace.id,
    workspaces: data.workspaces,
    pendingCounts,
    renderSideChat,
    threadAttention,
    viewerId,
  });
}
