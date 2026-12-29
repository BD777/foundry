import type { ChatMessageItem } from "./conversation-types";
import { isPersonInput, isTurnInput, turnSource } from "./turn-source";

/**
 * "Only my conversation" hides turns the person did not start, the latest
 * one too. A turn runs from its input (a user message that was not steered
 * into a running turn, or the divider of a turn the agent ran on its own) to
 * the next one. It hides when the person did not start it and said nothing
 * in it, it does not run now, and no question in it waits for an answer.
 *
 * Otherwise every turn keeps its place under its own source row. In a chat
 * that sent work to child sessions, a turn one of them started shows as that
 * row with the start of the answer, and opens in place: one row per turn, so
 * an answer the person is waiting for is never out of sight (what the
 * grouped fold before DEV-246 got wrong). The latest turn stays whole, and
 * so do turns that end background work or a timer.
 */

/** Turns child sessions started show compactly, but for the ones opened. */
export interface ChildTurns {
  /** The chat's child sessions, to tell their messages from other sessions'. */
  sessionIds: ReadonlySet<string>;
  /** Ids of the inputs whose turns the person opened. */
  opened: ReadonlySet<string>;
}

export interface VisibleSessionTurns {
  /** The rows to show: every message, or those "only my conversation" keeps. */
  rows: ChatMessageItem[];
  /** Turns hidden now by "only my conversation". */
  hiddenTurns: number;
  /** For a message inside a closed compact turn: the input that opens it. */
  compactInputOf: ReadonlyMap<string, string>;
}

const nothingCompact: ReadonlyMap<string, string> = new Map();

function runsNow(message: ChatMessageItem): boolean {
  return Boolean(message.streaming) || message.kind === "waiting";
}

function waitsForAnswer(message: ChatMessageItem): boolean {
  return (
    Boolean(message.questions?.length) && message.questionState !== "answered"
  );
}

/** A finished turn the person neither started nor spoke in. */
function turnRanWithoutPerson(
  messages: readonly ChatMessageItem[],
  start: number,
  end: number,
): boolean {
  if (!turnSource(messages[start]!)) return false;
  for (let index = start; index < end; index += 1) {
    const message = messages[index]!;
    if (runsNow(message) || waitsForAnswer(message)) return false;
    if (isPersonInput(message)) return false;
  }
  return true;
}

/**
 * Whether the chat's child sessions alone started the turn: with a report,
 * which only children send, a message of theirs, or several of these
 * Foundry delivered together.
 */
function startedByChild(
  message: ChatMessageItem,
  sessionIds: ReadonlySet<string>,
): boolean {
  const source = turnSource(message);
  if (source?.kind === "report") return true;
  const isChild = (id?: string) => Boolean(id && sessionIds.has(id));
  if (source?.kind === "session")
    return isChild(message.inputSource?.sessionId ?? message.sentBy?.sessionId);
  return Boolean(
    source?.kind === "notice" &&
    source.notices?.length &&
    source.notices.every(
      ({ kind, sessionId }) =>
        /^report(?:_|$)/.test(kind) ||
        (kind === "session_message" && isChild(sessionId)),
    ),
  );
}

/** A turn that failed or was stopped says so in full. */
function endedInTrouble(
  messages: readonly ChatMessageItem[],
  start: number,
  end: number,
): boolean {
  return messages
    .slice(start, end)
    .some(({ kind }) => kind === "failure" || kind === "stopped");
}

/** What the turn answered last, for its compact row. */
function lastAnswer(
  messages: readonly ChatMessageItem[],
  start: number,
  end: number,
): string {
  for (let index = end - 1; index > start; index -= 1) {
    const message = messages[index]!;
    if (
      message.role === "bot" &&
      (message.kind === undefined || message.kind === "message") &&
      typeof message.text === "string" &&
      message.text.trim()
    )
      return message.text;
  }
  return "";
}

export function visibleSessionTurns(
  messages: readonly ChatMessageItem[],
  {
    onlyMine = false,
    childTurns,
  }: { onlyMine?: boolean; childTurns?: ChildTurns } = {},
): VisibleSessionTurns {
  if (!onlyMine && !childTurns)
    return {
      rows: messages as ChatMessageItem[],
      hiddenTurns: 0,
      compactInputOf: nothingCompact,
    };
  const starts: number[] = [];
  messages.forEach((message, index) => {
    if (isTurnInput(message)) starts.push(index);
  });
  const rows: ChatMessageItem[] = [];
  const compactInputOf = new Map<string, string>();
  let hiddenTurns = 0;
  let shownFrom = 0;
  starts.forEach((start, index) => {
    const end = starts[index + 1] ?? messages.length;
    const input = messages[start]!;
    if (onlyMine) {
      if (!turnRanWithoutPerson(messages, start, end)) return;
      rows.push(...messages.slice(shownFrom, start));
      hiddenTurns += 1;
    } else {
      if (
        index === starts.length - 1 ||
        !startedByChild(input, childTurns!.sessionIds) ||
        !turnRanWithoutPerson(messages, start, end) ||
        endedInTrouble(messages, start, end)
      )
        return;
      const opened = childTurns!.opened.has(input.id);
      rows.push(...messages.slice(shownFrom, start), {
        ...input,
        compactTurn: { answer: lastAnswer(messages, start, end), opened },
      });
      if (opened) rows.push(...messages.slice(start + 1, end));
      else
        for (let hidden = start + 1; hidden < end; hidden += 1)
          compactInputOf.set(messages[hidden]!.id, input.id);
    }
    shownFrom = end;
  });
  if (!shownFrom)
    return {
      rows: messages as ChatMessageItem[],
      hiddenTurns: 0,
      compactInputOf: nothingCompact,
    };
  rows.push(...messages.slice(shownFrom));
  return { rows, hiddenTurns, compactInputOf };
}
