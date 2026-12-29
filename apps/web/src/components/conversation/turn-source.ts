import type {
  AgentSessionInputSource,
  AgentSessionNotice,
} from "@bd777/foundry-protocol";
import type {
  ChatMessageItem,
  ConversationBackgroundTask,
} from "./conversation-types";

/**
 * Who started a turn. The person's inputs and relayed words use their bubble; every other
 * input names its source above a compact system row, so an answer that a
 * timer, a background task or another session brought into the conversation
 * never reads as the person's.
 *
 * The server states the source on the input event (`inputSource`, DEV-246);
 * a transcript stored before that field still holds only the markers
 * Foundry wrote into the prompt, which the legacy fallback reads.
 */
export type TurnSourceKind =
  | "session"
  | "report"
  | "background"
  | "scheduled"
  | "notice"
  | "channel"
  | "automatic";

export interface TurnSource {
  kind: TurnSourceKind;
  /** The session that sent it (session, report), or the work that woke it. */
  title?: string;
  onOpen?: () => void;
  /** A child report's session, linked by its title when no sender resolved it (DEV-289). */
  sessionId?: string;
  /**
   * A Foundry notice that relays the person's answer or note.
   */
  relay?: PersonWordsNotice;
  notices?: AgentSessionNotice[];
  trackedChatNotice?: {
    ended: boolean;
    chat?: ChatMessageItem["trackedChat"];
  };
  /** The raw kind, for a source this build does not know. */
  raw?: string;
  /** A child report's turn status: completed, failed or canceled. */
  status?: string;
  /** A child report's final answer, shown instead of the report's prose. */
  body?: string;
  /** Background tasks the turn followed: named in the title, detailed below (DEV-249). */
  tasks?: ConversationBackgroundTask[];
  /** Free text under the row's expansion: a timer's prompt, an old event's summary. */
  detail?: string;
  /** The timer was delivered late; the message text says so. */
  caughtUp?: boolean;
}

/** A title that still reads on one line: the prompt's first line, clipped. */
const continuationTitleLimit = 80;

/** The first non-empty line of a prompt, clipped for a source row's title. */
export function continuationTitle(
  text: string | undefined,
): string | undefined {
  const first = (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return undefined;
  return first.length > continuationTitleLimit
    ? `${first.slice(0, continuationTitleLimit).trimEnd()}…`
    : first;
}

function continuationDetail(message: ChatMessageItem): string | undefined {
  return (
    message.continuationBody?.trim() ||
    message.continuationDetail?.trim() ||
    undefined
  );
}

/** A timer's row: a short title, with the whole prompt under its expansion. */
function scheduledSource(message: ChatMessageItem): TurnSource {
  const body = continuationDetail(message);
  const title = continuationTitle(body);
  // A prompt longer than its title, or with more lines, stays expandable.
  const long = Boolean(
    body && (body !== title || body.split(/\r?\n/).length > 1),
  );
  return {
    kind: "scheduled",
    title,
    ...(long && body ? { detail: body } : {}),
    ...(message.continuationCatchUp ? { caughtUp: true } : {}),
  };
}

/** A background turn's row: task names in the title, command and output below. */
function backgroundSource(message: ChatMessageItem): TurnSource {
  const detail = continuationDetail(message);
  return {
    kind: "background",
    ...(message.backgroundTasks?.length
      ? { tasks: message.backgroundTasks }
      : {}),
    ...(detail ? { detail } : {}),
    ...(message.continuationCatchUp ? { caughtUp: true } : {}),
  };
}

export type PersonWordsNoticeKind = "question_answer" | "decision_note";

export interface PersonWordsNotice {
  kind: PersonWordsNoticeKind;
  /** What the words answer: the question, what an item waits for, the approval. */
  subject?: string;
  words: string;
  answers?: AgentSessionInputSource["answers"];
  pendingItemId?: string;
}

export function personWordsEntry(
  kind: string | undefined,
  subject: string | undefined,
  words: string | undefined,
  pendingItemId?: string,
  answers?: AgentSessionInputSource["answers"],
): PersonWordsNotice | undefined {
  if (kind !== "question_answer" && kind !== "decision_note") return undefined;
  const text = words?.trim() ?? "";
  if (!text && !answers?.length) return undefined;
  return {
    kind,
    subject: subject?.trim(),
    words: text,
    pendingItemId,
    answers,
  };
}

/**
 * The person's words a Foundry notice relays, read from the fields the
 * server set on its source (question, personWords). The prompt's frame is
 * written for the model and never read here: an input stored before those
 * fields shows as a generic notice.
 */
function personWordsNotice(
  message: ChatMessageItem,
): PersonWordsNotice | undefined {
  const source = message.inputSource;
  if (source?.kind !== "foundry_notice") return undefined;
  return personWordsEntry(
    source.noticeKind,
    source.question,
    source.personWords,
    source.pendingItemId ??
      source.notices?.find((entry) => entry.kind === source.noticeKind)
        ?.pendingItemId,
    source.answers,
  );
}

/** A legacy event's marker opening a child session's turn_end report. */
const reportPrefix = "Foundry report:";
/** A legacy event's marker opening an input the server sent, not the person. */
const noticePrefix = "[Foundry]";

export function isTrackedChatNotice(
  source: { kind: string; noticeKind?: string } | undefined,
) {
  return (
    source?.kind === "foundry_notice" && source.noticeKind === "tracked_chat"
  );
}

function trackedChatSource(message: ChatMessageItem): TurnSource {
  // Older persisted tracked-chat notices carry the outcome in the fact.
  // Only the known status vocabulary is used for the display label.
  const fact = textOf(message).replace(/^\[Foundry\]\s*/, "");
  const source = message.inputSource;
  const entry = source?.notices?.[0];
  const status =
    source?.status ??
    fact.match(
      /^Status: (queued|running|blocked|completed|failed|canceled)\r?$/m,
    )?.[1];
  return {
    kind: "notice",
    status,
    trackedChatNotice: {
      ended: entry
        ? entry.kind === "tracked_chat_ended"
        : fact.startsWith("A chat the person linked to the item ended a turn."),
      chat: message.trackedChat,
    },
  };
}

function plainUserMessage(message: ChatMessageItem): boolean {
  return (
    message.role === "user" &&
    (message.kind === undefined || message.kind === "message")
  );
}

function textOf(message: ChatMessageItem): string {
  return typeof message.text === "string" ? message.text.trimStart() : "";
}

/**
 * Whether the message starts a turn: a user message that was not steered
 * into a running turn, or the divider of a turn the agent ran on its own.
 */
export function isTurnInput(message: ChatMessageItem): boolean {
  if (message.kind === "boundary") return Boolean(message.continuation);
  return plainUserMessage(message) && !message.steered && !message.steer;
}

/** The source the server stated, or undefined for the person's own input. */
function structuredSource(
  message: ChatMessageItem,
  source: AgentSessionInputSource,
): TurnSource | undefined {
  const sender = message.sentBy;
  switch (source.kind) {
    case "person":
      return undefined;
    case "session":
      return {
        kind: "session",
        title: sender?.label ?? source.title,
        onOpen: sender?.onOpen,
      };
    case "child_report":
      return {
        kind: "report",
        title: sender?.label ?? source.title,
        onOpen: sender?.onOpen,
        // A resolved sender that cannot be opened is "another session": no link.
        ...(sender || !source.sessionId ? {} : { sessionId: source.sessionId }),
        status: source.status,
        body: source.response,
      };
    case "background":
      return backgroundSource(message);
    case "scheduled":
      return scheduledSource(message);
    case "foundry_notice": {
      if (isTrackedChatNotice(source)) return trackedChatSource(message);
      const relay = personWordsNotice(message);
      return relay
        ? { kind: "notice", relay }
        : {
            kind: "notice",
            notices: source.notices?.length
              ? source.notices
              : source.noticeKind
                ? [{ kind: source.noticeKind }]
                : undefined,
          };
    }
    case "channel":
      return { kind: "channel" };
    default:
      return { kind: "automatic", raw: source.kind };
  }
}

/**
 * The input's source, or undefined for what the person typed. The server's
 * `inputSource` decides; the prompt markers only cover events stored before
 * it existed.
 */
export function turnSource(message: ChatMessageItem): TurnSource | undefined {
  if (isTurnInput(message)) return inputSourceOf(message);
  if (!plainUserMessage(message)) return undefined;
  // A Foundry notice or a child's report steered into a running turn is
  // still a system row, never a bubble that reads as the person's.
  const source = inputSourceOf(message);
  return message.inputSource?.kind === "foundry_notice" ||
    source?.kind === "report"
    ? source
    : undefined;
}

/**
 * Whether a user message carries the person's own words, whether it opened a
 * turn or was steered into one: not a report, a Foundry notice, a timer, a
 * channel batch or another session's message.
 */
export function isPersonInput(message: ChatMessageItem): boolean {
  return plainUserMessage(message) && !inputSourceOf(message);
}

function inputSourceOf(message: ChatMessageItem): TurnSource | undefined {
  if (message.channelOrigin && !message.inputSource) return { kind: "channel" };
  const legacy = legacyFoundrySource(
    textOf(message),
    message.inputSource,
    message.sentBy?.sessionId,
  );
  if (legacy) return structuredSource(message, legacy);
  if (message.inputSource)
    return structuredSource(message, message.inputSource);
  if (message.kind === "boundary" && message.continuation) {
    if (message.continuation === "background") return backgroundSource(message);
    if (message.continuation === "scheduled") return scheduledSource(message);
    return { kind: "automatic", raw: message.continuation };
  }
  if (message.sentBy)
    return {
      kind: "session",
      title: message.sentBy.label,
      onOpen: message.sentBy.onOpen,
    };
  return undefined;
}

/** Older events have only the server's marker. Identify the notice without
 * treating the prose after that marker as display data. */
export function legacyFoundrySource(
  text: string,
  source?: AgentSessionInputSource,
  senderSessionId?: string,
): AgentSessionInputSource | undefined {
  if (source && source.kind !== "session") return undefined;
  if (text.startsWith(reportPrefix) && (source?.sessionId || senderSessionId))
    return {
      kind: "child_report",
      sessionId: source?.sessionId ?? senderSessionId,
    };
  if (text.startsWith("Foundry alert:"))
    return { kind: "foundry_notice", noticeKind: "session_alert" };
  if (text.startsWith("Foundry question:"))
    return { kind: "foundry_notice", noticeKind: "relayed_question" };
  if (
    /^Foundry held \d+ messages from other sessions while this session could not take them\./.test(
      text,
    ) &&
    /^(?:\[Foundry\]|Foundry (?:report|question|alert):)/m.test(text)
  )
    return { kind: "foundry_notice", noticeKind: "inbox_batch" };
  if (!source && text.startsWith(noticePrefix))
    return { kind: "foundry_notice" };
  return undefined;
}

/** Only the person's relayed words and a helper's final answer belong in the body. */
export function sourceBody(message: ChatMessageItem): string {
  const source = message.inputSource;
  const relay = personWordsNotice(message);
  if (relay) return relay.words;
  if (
    source?.kind === "foundry_notice" ||
    legacyFoundrySource(textOf(message), source, message.sentBy?.sessionId)
  )
    return "";
  if (source?.kind === "child_report") return source.response?.trim() ?? "";
  return typeof message.text === "string" ? message.text.trim() : "";
}
