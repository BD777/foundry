import type { ChatAttachment, SessionInputAnnotation } from "./contract.gen.js";

/** A durable, authenticated input. Delivery is not task completion. */
export interface PersonalAgentInboxEntry {
  id: string;
  rootId: string;
  timezone?: string;
  channel: string;
  messageId: string;
  text: string;
  status: string;
  revision: number;
  inputId: string;
  sessionId?: string;
  waitingReason?: string;
  createdAt: string;
  updatedAt: string;
  resultStatus?: string;
  resultText?: string;
  resultError?: string;
  resultTruncated?: boolean;
  /** A failed attempt's error, classified as a failed turn's is. */
  resultFailure?: PersonalAgentInboxFailure;
  /** Who gave up on the message ("不再处理"); empty until then. */
  dismissedBy?: string;
  dismissedAt?: string;
  /** Files uploaded for a web message; delivered with its turn. */
  attachments?: ChatAttachment[];
  /** The answer passages a web message annotates; its text carries their wrapper. */
  annotations?: SessionInputAnnotation[];
  /** The item an item conversation's message is about; empty for the home. */
  itemId?: string;
  /** Workspace explicitly picked in the Assistant composer. */
  workspaceRef?: string;
}

export interface PersonalAgentInboxFailure {
  /**
   * quota_exhausted, rate_limited, provider_unavailable,
   * provider_mismatch, host_stopped or other.
   */
  category: string;
  /** When the provider said it takes requests again. */
  resetAt?: string;
}

export interface PersonalAgentInboxAction {
  action: string;
  revision: number;
  requestId: string;
}

export interface PersonalAgentInboxCapture {
  messageId: string;
  text: string;
  attachments?: ChatAttachment[];
  annotations?: SessionInputAnnotation[];
  /** Makes the message one for an item's conversation. */
  itemId?: string;
  workspaceRef?: string;
}

/** Why the assistant's conversation went on in a fresh context (DEV-336). */
export type ConversationBreakReason =
  | "idle"
  | "context_full"
  | "assistant"
  | "person"
  | "model_changed"
  | "restarted";

/**
 * Where the assistant's conversation went on in a fresh context (DEV-336):
 * `sessionId` is the part it ended, `nextSessionId` the one it started
 * (absent while the break is only asked for and no message took it yet).
 */
export interface ConversationBreak {
  sessionId: string;
  reason: ConversationBreakReason | (string & {});
  /** The assistant's handoff for the next part (reason assistant). */
  note?: string;
  requestedAt?: string;
  nextSessionId?: string;
  /** How long the conversation was quiet before the next part. */
  idleSeconds?: number;
  /** The ended part's context size. */
  contextTokens?: number;
  /** When the next part started. */
  at?: string;
}
