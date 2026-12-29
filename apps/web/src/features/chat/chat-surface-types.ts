import type { ToastTone } from "../../components/ui/toast";
import type { SelectMenuAction } from "../../components/ui/select-menu";
import type { AccountUsageTarget } from "./context/chat-account-usage-model";
import type { ReactNode } from "react";
import type {
  AgentModelOption,
  AgentSessionSchedule,
  ChatAttachment,
  ClaudeEffort,
  ClaudePermissionMode,
  ClaudeTimerWake,
  CodexApprovalPolicy,
  CodexReasoningEffort,
  CodexSandboxMode,
  CodexSpeed,
  MessageChannelOriginSummary,
  ObservedAccountUsage,
} from "@bd777/foundry-protocol";
import type { RuntimeKind } from "../../components/agent-runtime/runtime-mark";
import type { ComposerPrivateMode } from "../../components/agent-runtime/agent-runtime-controls";
import type { SlashSuggestion } from "../../components/ui/slash-menu";
import type {
  ChatContextCardData,
  ChatRunningBackgroundWork,
} from "./chat-types";
import type { ChildChat } from "./context/child-chats";
import type { ChatListStatus } from "./list/chat-list-state";
import type { ChatTimerFire } from "./chat-types";
import type { ChatUpdateTime } from "./chat-time";

export interface ChatListItem {
  id: string;
  archiveBlocked?: boolean;
  issueOwned?: boolean;
  /** Last conversation activity, from the server; the list orders by it. */
  activityAt?: string;
  updateTime?: ChatUpdateTime;
  onSelect: () => void;
  runtime?: Exclude<RuntimeKind, "mock">;
  selected?: boolean;
  title: string;
  status: ChatListStatus;
  /** Its agent holds timers that will wake the idle chat. */
  scheduled?: boolean;
  blocked?: boolean;
  blockedReason?: string;
  /** Status "waiting": the offline device its queued work waits for. */
  waitingFor?: string;
  /** Who started it, when another session did: "Started by <title>". */
  startedBy?: string;
  /** A channel session's turn origin (DEV-234), for the row mark and grouping. */
  channelOrigin?: MessageChannelOriginSummary;
  /** A channel session's row line: segment date and why it started. */
  channelMeta?: string;
  unread: boolean;
  /** Open pending items of the chat (DEV-079), shown as a count. */
  pendingCount?: number;
  /** Direct sub-sessions whose work keeps this chat waiting. */
  waitingChildCount?: number;
  foundrySessionId: string;
  nativeSessionId?: string;
  /** A private chat: a lock on its row, and Done instead of Archive. */
  private?: boolean;
  renaming?: boolean;
  onRename: (title: string) => Promise<void>;
  onAutoRename: () => Promise<void>;
  onMarkUnread: () => void;
  /** Its latest answer was seen outside its own page (beside another chat). */
  onRead?: () => void;
  onNotify: (message: string, tone?: ToastTone) => void;
}

export type { ChatMessageItem } from "../../components/conversation/conversation-types";
import type {
  ChatMessageItem,
  ConversationProps,
} from "../../components/conversation/conversation-types";

export interface ChatAgentOption {
  disabled?: boolean;
  /** Short reason shown under the label inside the open menu. */
  detail?: string;
  /** Device the agent runs on, used for the device-settings entry. */
  deviceId?: string;
  label: string;
  runtime: Exclude<RuntimeKind, "mock">;
  /** Full technical text exposed as the row's native tooltip. */
  title?: string;
  /** Short source line under the label, e.g. "Workspace default". */
  meta?: string;
  value: string;
}

/**
 * Why the selected chat takes no message here, shown in place of the
 * composer, with where to go instead.
 */
export interface ChatThreadNotice {
  title: string;
  message: string;
  tone?: "info" | "warning";
  /** `showsList`: on a narrow screen the action shows the chat list. */
  action?: { label: string; onSelect: () => void; showsList?: boolean };
}

/** What a chat open beside another knows of the chat that hosts it. */
export interface ChatSideHost {
  sessionId: string;
  title: string;
  /** Every child of the hosting chat, this one too, in the list's order. */
  children: readonly ChildChat[];
  onClose: () => void;
  onOpenAlone: () => void;
  onSelect: (child: ChildChat) => void;
}

export interface ChatSurfaceProps {
  workspaceChatRead?: { sessionId: string; revision: string };
  tracking?: { sessionId: string; title: string };
  /**
   * A conversation hosted by something else, with no chat navigation: a
   * source conversation in a dialog, or (`side`) a child session beside the
   * chat that started it.
   */
  embedded?: { messageId?: string; side?: ChatSideHost };
  /**
   * Shows a child session beside this chat. Without it the chat's children
   * are links in its work list.
   */
  renderSideChat?: (host: ChatSideHost) => ReactNode;
  archiveCount?: number;
  onArchive?: (input: {
    chatIds?: string[];
    groupId?: string;
    expectedChatIds?: string[];
    selectionAfterArchive?: string;
  }) => Promise<void>;
  archiveBanner?: ReactNode;
  archiveToast?: {
    id?: string;
    count: number;
    busy: boolean;
    onUndo: () => Promise<void>;
  };
  onChatsDeleted?: (chatIds: string[]) => Promise<void>;
  /** A new chat may start private (the composer's toggle). */
  privateDraft?: ComposerPrivateMode;
  /**
   * The open chat is private: its header says so and, with `onDone`,
   * offers to finish and delete it.
   */
  privateChat?: { onDone?: () => void };
  /** Finishes and deletes a private chat from its row's menu. */
  onFinishPrivateChat?: (
    chat: ChatListItem,
    returnFocusTo: HTMLElement | null,
  ) => void;
  workspaceId: string;
  /** Why the caller may only read this workspace's chats. */
  readOnlyReason?: string;
  /** Why the selected chat alone cannot be continued here (see ChatThreadNotice). */
  threadNotice?: ChatThreadNotice;
  /**
   * The chat selected, as the address names it: on a narrow screen a chat
   * opened (by a link, from another view) shows its thread, not the list.
   */
  selectedChatId?: string;
  agentActive?: boolean;
  agentActiveSessionId?: string;
  waitingChildCount?: number;
  agentOptions: ChatAgentOption[];
  /** Picker rows that act instead of selecting (connection setup, …). */
  agentPickerActions?: SelectMenuAction[];
  attachmentUploading?: boolean;
  attachments?: ChatAttachment[];
  chats: ChatListItem[];
  chatTitle: ReactNode;
  /** Each folder's listable chats: what it draws and what it still holds. */
  groupMemberCounts?: Readonly<Record<string, number>>;
  groupMemberLoading?: Readonly<Record<string, boolean>>;
  /** The folder has added at least one page of its older chats. */
  groupMemberLoaded?: Readonly<Record<string, boolean>>;
  /** A folder read every page it had: it adds no older row again. */
  groupMemberExhausted?: Readonly<Record<string, boolean>>;
  /** Reads the next page of a folder's chats the list's window left out. */
  onLoadGroupMembers?: (groupId: string) => void;
  /** Open pending items per chat (DEV-079), from the shell. */
  pendingCounts?: Readonly<Record<string, number>>;
  /** Pinned above the open chat's composer: what it waits for the person on. */
  threadAttention?: ReactNode;
  accountUsage?: AccountUsageTarget;
  observedAccountUsage?: ObservedAccountUsage;
  usageCompletion?: string;
  contextCard?: ChatContextCardData;
  /** The side panel (the context card) is on screen, or no longer is. */
  onContextPanelVisibleChange?: (visible: boolean) => void;
  /** Set when refreshing the subagents failed: the panel offers a retry. */
  onRetrySubagents?: () => void;
  /** Above the first message: how the transcript loads, older messages. */
  history?: ReactNode;
  /** The person scrolled to the first message. */
  onReachHistoryStart?: () => void;
  /**
   * Reads back to the message a link opened the chat at (?message=) while
   * the transcript has not loaded it; asked again as the transcript changes.
   */
  onSeekMessage?: (messageId: string) => void;
  /** A message the seek found the chat no longer holds. */
  missingMessageId?: string;
  /** Tells the person the link's message is not in the chat any more. */
  onMessageMissing?: () => void;
  /**
   * Background work still running while no turn is: the chat is idle, yet
   * its agent's commands or subagents keep working.
   */
  backgroundWork?: ChatRunningBackgroundWork;
  /** Timers the agent holds: the idle chat wakes when the next is due. */
  schedule?: AgentSessionSchedule;
  /** What the schedule's session says of its timers' last wakes. */
  scheduleWakes?: {
    busy: boolean;
    wakes: ReadonlyMap<string, ClaudeTimerWake>;
    /** The timers' last ended run, when it failed. */
    failedRun?: ChatTimerFire;
  };
  antigravityEffort?: string;
  antigravityPermissionMode?: string;
  claudeEffort: ClaudeEffort | "";
  claudePermissionMode: ClaudePermissionMode;
  codexApprovalPolicy: CodexApprovalPolicy;
  codexReasoningEffort: CodexReasoningEffort | "";
  codexSandboxMode: CodexSandboxMode;
  codexSpeed: CodexSpeed;
  modelLoadFailed?: boolean;
  modelLoading?: boolean;
  modelOptions: AgentModelOption[];
  modelValue: string;
  messages: ChatMessageItem[];
  /** Skills offered by the composer "/skill" menu (workspace selection). */
  slashSkills?: SlashSuggestion[];
  onAgentChange: (value: string) => void;
  onAttachmentsAdd?: (files: File[]) => void;
  onAttachmentRemove?: (id: string) => void;
  onAttachmentsRestore?: (attachments: ChatAttachment[]) => void;
  onCancelActive?: (sessionId?: string) => Promise<void> | void;
  /**
   * The workspace's device is offline: what is sent waits for it. With
   * `waitingSessionId`, the open chat's session already waits and may be
   * cancelled.
   */
  offlineDevice?: { label: string; waitingSessionId?: string };
  onAntigravityPermissionModeChange?: (value: string) => void;
  onAntigravityEffortChange?: (value: string) => void;
  onClaudeEffortChange: (value: ClaudeEffort | "") => void;
  onClaudePermissionModeChange: (value: ClaudePermissionMode) => void;
  onCodexApprovalPolicyChange: (value: CodexApprovalPolicy) => void;
  onCodexReasoningEffortChange: (value: CodexReasoningEffort | "") => void;
  onCodexSandboxModeChange: (value: CodexSandboxMode) => void;
  onCodexSpeedChange: (value: CodexSpeed) => void;
  onModelChange: (value: string) => void;
  onNewChat: () => void;
  onResetControls: () => void;
  onRetryModels?: () => void;
  onSend: ConversationProps["onSend"];
  onSteer?: ConversationProps["onSteer"];
  /** The selected chat's queued messages, kept and sent by the server. */
  queue: NonNullable<ConversationProps["serverQueue"]>;
  selectedAgentId: string;
  sendDisabled?: boolean;
  sendDisabledReason?: string;
  /** Why no chat can be started here now (the workspace is paused). */
  newChatDisabledReason?: string;
  /** A message channel's workspace (DEV-234): sessions grouped by conversation. */
  channelWorkspace?: boolean;
  sending?: boolean;
  threadKey: string;
}
