import type {
  AgentQuestion,
  ItemWaitQuestion,
  ItemWaitSelection,
  PendingQuestionDetails,
  PersonalAgentItemDeliverableRef,
  PendingSessionReference,
} from "@bd777/foundry-protocol";
import { request, sharedGetJSON, type RequestOptions } from "./http";

/**
 * Where a pending item was found (DEV-079): in a session or an Issue; or,
 * the person's own (DEV-125), a connected account to authorize again
 * ("account") or a device's sign-in that expired ("connector").
 */
export type PendingSource =
  | "question"
  | "issue_question"
  | "turn_failed"
  | "needs_hands"
  | "account"
  | "connector"
  | "helper_stuck"
  /** A bundle update whose canary check failed was rolled back (DEV-154). */
  | "bundle_update"
  /**
   * A message channel hit its delivery limit or its feed had a gap
   * (DEV-203); it names the assistant and opens its channels.
   */
  | "message_channel"
  /**
   * A saved message the person's assistant did not process (DEV-254): its
   * attempt failed or it waits on something only the person can fix. Its
   * rule is the waiting reason; a failed attempt names its category.
   */
  | "assistant_inbox"
  /**
   * A connector write outside what the session was granted (DEV-265): the
   * person allows or refuses that exact request.
   */
  | "connector_write"
  /**
   * A note from the assistant that needs no decision (DEV-278): the person
   * reads it and dismisses it.
   */
  | "notice"
  /**
   * A question the assistant asks the person itself (needs_you ask, DEV-293):
   * the person answers it here, and the answer goes to the assistant's
   * conversation.
   */
  | "assistant_question"
  /**
   * An item whose plan waits on the person (plan.waitingOn person): the
   * person answers it here, and the answer goes to whoever follows the item.
   */
  | "item_wait"
  /** A scheduled reminder for an item that came due (DEV-357). */
  | "reminder"
  /** The assistant's daily digest of open items and work (DEV-357). */
  | "digest"
  /** An item the assistant or a session marked done (DEV-415). */
  | "item_done"
  /**
   * An item still in trouble after its follower was told (DEV-422; its rule
   * is the activity reason): the person may reply, and the reply goes to
   * whoever follows the item, as an item_wait answer does.
   */
  | "item_attention";

/**
 * Who handles an open item (docs/assistant-orchestration.md §h): the person
 * (also when absent), or their assistant, for its own helpers' items.
 */
export type PendingHandler = "person" | "assistant";

/**
 * Why an item the assistant handled came to the person: it handed it over
 * (with its note), it was stopped, its computer was offline, or its
 * 10-minute deadline passed without acknowledgement.
 */
export type PendingHandedReason =
  "assistant" | "assistant_stopped" | "assistant_offline" | "assistant_timeout";

/** How the item ended; escalation is replaced by the person's later action. */
export type PendingOutcome =
  | "assistant_answered"
  /** The assistant closed the item with a reason and no answer (closeReason). */
  | "assistant_closed"
  | "handed_over"
  | "escalated_timeout"
  | "auto_resolved"
  | "person_answered"
  | "person_dismissed_not_needed"
  | "person_abandoned"
  | "withdrawn"
  /** The list item the card existed for was closed (done or dropped). */
  | "item_closed";

export type PendingState =
  "open" | "replied" | "superseded" | "done" | "dismissed" | "abandoned";

/** The states the person sets by hand: closed three ways, or open again. */
export type PendingSettableState = "open" | "done" | "dismissed" | "abandoned";

/** How a failed assistant attempt ended, as it was classified (DEV-254). */
export type PendingFailureCategory =
  | "quota_exhausted"
  | "rate_limited"
  | "provider_unavailable"
  | "provider_mismatch"
  | "host_stopped"
  | "other";

/**
 * Something in a session that waits for the person, in its source's own
 * words: a question an Agent asked, an Issue's question, a turn that failed,
 * a tool error only the person can clear.
 */
export interface PendingItem extends PendingSessionReference {
  id: string;
  /** The assistant this item belongs to, or absent when unassigned. */
  assistantId?: string;
  /** Its label as the person sees it in the needs-you filter. */
  assistantName?: string;
  workspaceId: string;
  workspaceName?: string;
  sessionId?: string;
  /**
   * The open item the entry is stuck on, when its session works on one: a
   * helper's item, or the one item its session holds.
   */
  itemId?: string;
  itemAssistantId?: string;
  itemText?: string;
  /** Full text of the exact current item wait, verified by the server. */
  itemWaitText?: string;
  waitQuestion?: ItemWaitQuestion;
  /**
   * The assistant whose own conversation the entry's session is: the page
   * names it, not the conversation's title (its first message).
   */
  conversationAssistant?: PendingAssistant;
  issueId?: string;
  /** The transcript event, and message, it was found in. */
  eventId?: string;
  messageId?: string;
  questionIndex?: number;
  assumed?: boolean;
  source: PendingSource;
  /**
   * "permission" on a needs_hands item; an Issue question's kind; the
   * connector kind of an account or connector item (its Connectors tab).
   */
  rule?: string;
  state: PendingState;
  title: string;
  excerpt: string;
  context?: string;
  /**
   * What a question card points to for reading first: the assistant's own
   * references, or the delivered documents of the card's item. File
   * references carry their workspace.
   */
  refs?: PersonalAgentItemDeliverableRef[];
  /**
   * An assistant's question (assistant_question): the input of the turn that
   * asked it. With sessionId it reads that turn's reply (DEV-419).
   */
  askedInputId?: string;
  questions?: AgentQuestion[];
  /** Headers collected from legacy per-question rows by pendingCards. */
  questionSetHeaders?: (string | undefined)[];
  /**
   * The open connector writes of one session made for one purpose, oldest
   * first, collected by pendingCards onto the first of them (DEV-412).
   */
  writeSet?: PendingItem[];
  options?: string[];
  recommendation?: string;
  questionDetails?: PendingQuestionDetails;
  occurrences: number;
  /** An unprocessed message's failed attempt: its category and reset time. */
  failureCategory?: PendingFailureCategory;
  failureResetAt?: string;
  /** When an unprocessed message was sent: its inbox entry's time (DEV-254). */
  messageAt?: string;
  handler?: PendingHandler;
  /** What the assistant told the person when it handed the item over. */
  note?: string;
  handedReason?: PendingHandedReason;
  handedAt?: string;
  deadlineAt?: string;
  acknowledgedAt?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolutionReason?: string;
  resolutionDetail?: string;
  outcome?: PendingOutcome;
  /** The answer the item got, at most 1,000 characters (DEV-291). */
  answer?: string;
  answerReason?: string;
  /** Who gave the answer (DEV-291). */
  answeredBy?: "assistant" | "person";
  /** The reason the assistant gave when it closed the item (outcome assistant_closed). */
  closeReason?: string;
  /** An approval asks for this: Markdown with the command or the changed paths. */
  approval?: boolean;
  /** The approval's detail, Markdown: a ```sh command or a list of changed paths. */
  detail?: string;
  /** What a connector-write item asks the person to decide (DEV-265). */
  connectorWrite?: PendingConnectorWriteDetail;
  /**
   * Whether the request went to the person as a Feishu card, or why not:
   * only on an open request the person handles whose kind earns a notice.
   */
  notice?: PendingNoticeStatus;
  /** Where an open item began: the person's own words that set it going. */
  origin?: PendingOrigin;
}

/**
 * The person's own words an item's work started from: in a message
 * channel's chat (channel, conversation) or typed in a Foundry chat.
 */
export interface PendingOrigin {
  sessionId: string;
  at: string;
  text: string;
  channel?: string;
  conversation?: string;
  conversationKind?: string;
}

/** The notice row's state: queued, being sent, sent, answered from the card… */
export type PendingNoticeState =
  "queued" | "sending" | "sent" | "answered" | "failed" | "superseded";

/**
 * Why no notice was queued: no notify setting on the item's assistant nor
 * the default one; the setting does not take this kind; it names a sink that
 * is not a card; the Foundry bot has no direct chat with the person; the
 * server has no Web address; the assistant cannot be read.
 */
export type PendingNoticeSkip =
  | "no_sinks"
  | "kind_not_taken"
  | "not_card_sink"
  | "bot_not_paired"
  | "no_origin"
  | "assistant_unreadable";

export interface PendingNoticeStatus {
  state?: PendingNoticeState;
  skipped?: PendingNoticeSkip;
}

/** One connector write waiting for the person, in structured parts. */
export interface PendingConnectorWriteDetail {
  proposalId: string;
  /** What the write does: message, reaction, or write. */
  action?: "message" | "reaction" | "write";
  /** The operation in the person's words, e.g. 新建云文档. */
  operation?: string;
  /** The operation came from the connector, not from the request line. */
  operationNamed?: boolean;
  /** The session's own sentence on what the write does (DEV-412). */
  purpose?: string;
  /** Writes of one session with the same group share one card (DEV-412). */
  group?: string;
  /**
   * The person answered this write and the Server still lists it with its
   * group, because the group's card keeps it, with the outcome, while the
   * group is decided; the item's `answer` is the outcome.
   */
  groupHeld?: boolean;
  /** When the approval expires. */
  expiresAt?: string;
  /** Top-level string fields of the recorded body, as "key: value". */
  preview?: string[];
  /** The recorded body as JSON, for a disclosure. */
  body?: string;
  accountName?: string;
  targetType?: string;
  targetId?: string;
  /** The target's name, resolved when the proposal was made; empty when
   * the connector could not name it. */
  targetName?: string;
  text?: string;
  /** The channel conversation the request came from, when it did. */
  channelName?: string;
  conversationKind?: string;
  conversationName?: string;
  /** The request came from a session the assistant handed work to. */
  fromHelper?: boolean;
}

export interface PendingItemList {
  /** Open items and those resolved in the last week, newest first. */
  items: PendingItem[];
  /** Every assistant the person has, for filtering the global list. */
  assistants: PendingAssistant[];
  /** Open requests the person handles (notices are not counted). */
  open: number;
  /** Open items their assistant handles. */
  assistantOpen?: number;
  /** The person's open requests per chat (Issue questions are counted on the Issue). */
  bySession: Record<string, number>;
  /** Open notices: for the person's information, counted apart. */
  noticeOpen?: number;
}

export interface PendingAssistant {
  id: string;
  name: string;
  isDefault: boolean;
}

/** What the open list is narrowed to (GET /api/pending-items). */
export interface PendingListScope {
  /**
   * Only the open items, and the answered connector writes held with their
   * group's card: not what was resolved in the last week.
   */
  open?: boolean;
  /** Of those, one chat's. */
  sessionId?: string;
}

export function listPendingItems(
  options: RequestOptions & PendingListScope = {},
): Promise<PendingItemList> {
  const { open, sessionId, signal } = options;
  const query = new URLSearchParams();
  if (open) query.set("state", "open");
  if (sessionId) query.set("sessionId", sessionId);
  const search = query.toString();
  // Shared and conditional: an unchanged list costs a 304 (sharedReads).
  return sharedGetJSON(`/api/pending-items${search ? `?${search}` : ""}`, {
    signal,
  });
}

/**
 * What is open, in numbers: the shell's sidebar count and each chat's count,
 * without the items (GET /api/pending-items/counts).
 */
export interface PendingCountsBody extends PendingTally {
  /** The same counts without the items that belong to an Issue. */
  withoutIssues: PendingTally;
}

export interface PendingTally {
  /** Open requests the person handles (notices are not counted). */
  open: number;
  assistantOpen: number;
  noticeOpen: number;
  bySession: Record<string, number>;
}

export function getPendingCounts(
  options: RequestOptions = {},
): Promise<PendingCountsBody> {
  return sharedGetJSON("/api/pending-items/counts", options);
}

/** Marks an item done, abandoned or dismissed by hand, or opens it again. */
export function setPendingItemState(
  id: string,
  state: PendingSettableState,
): Promise<PendingItem> {
  return request("POST", `/api/pending-items/${encodeURIComponent(id)}/state`, {
    body: { state },
  });
}

/**
 * Asks for one more attempt of the saved message an unprocessed-message
 * item stands for (DEV-254). Only that source can be retried.
 */
export function retryPendingItem(
  id: string,
  requestId: string,
): Promise<PendingItem> {
  return request("POST", `/api/pending-items/${encodeURIComponent(id)}/retry`, {
    body: { requestId },
  });
}

/**
 * The person's answer to an item (POST /api/pending-items/{id}/answer). An
 * assistant's question goes to its conversation as the person's words and
 * closes the item; other items are answered in their conversation.
 */
export function answerPendingItem(
  id: string,
  text: string,
  idempotencyKey: string,
  selection?: ItemWaitSelection,
  answers?: string[],
  questionSelections?: ItemWaitSelection[],
): Promise<PendingItem> {
  return request(
    "POST",
    `/api/pending-items/${encodeURIComponent(id)}/answer`,
    { body: { text, selection, answers, questionSelections }, idempotencyKey },
  );
}

/**
 * Allows or refuses the exact connector write a connector-write item stands
 * for (DEV-265). Allowing makes Foundry send it; refusing sends nothing.
 */
export function decidePendingItem(
  id: string,
  allow: boolean,
): Promise<PendingWriteOutcome> {
  return request<{ status?: string; error?: string }>(
    "POST",
    `/api/pending-items/${encodeURIComponent(id)}/decide`,
    {
      body: { allow },
    },
  ).then((proposal) => ({
    status: pendingWriteStatus(proposal?.status),
    error: proposal?.error || undefined,
  }));
}

/**
 * What became of one connector write the person answered: sent, not sent
 * (with the reason), declined, or allowed with the assistant repeating it.
 */
export type PendingWriteStatus = "applied" | "failed" | "declined" | "accepted";
export interface PendingWriteOutcome {
  status: PendingWriteStatus;
  error?: string;
}

export function pendingWriteStatus(status: string | undefined) {
  return status === "applied" ||
    status === "failed" ||
    status === "declined" ||
    status === "accepted"
    ? status
    : "accepted";
}
