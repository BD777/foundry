import { useCallback, useEffect, useState } from "react";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import type { useAssistantConversation } from "./use-assistant-conversation";

const noPlaced: ReadonlySet<string> = new Set();

/** How long a shown part may take to read before a link gives up on it. */
const focusWaitMs = 10_000;
/**
 * How long the conversation stays unchanged before the transcript scrolls:
 * the parts read in after the message would otherwise push it away.
 */
const settleMs = 600;

/** The prefix of a home message that is an item's open question (PA-40). */
const questionPrefix = "pending:";

/**
 * A link to one message of the home conversation (`?message=<session>:<input>`,
 * DEV-414): the home reads back to it — older pages of its session when that
 * session is read (seekMessage), or earlier sessions until its session is —
 * then the transcript scrolls to it once the conversation has settled. A
 * message the conversation does not hold ends the link's request. An item's
 * question shown there (`?message=pending:<entry>`, PA-40) is found among
 * `placed`, the ids of the messages placed by time; it waits for the
 * requests to be read, then gives up.
 */
export function useHomeMessageFocus(
  conversation: Pick<
    ReturnType<typeof useAssistantConversation>,
    | "state"
    | "lines"
    | "sessionIds"
    | "shownSessionIds"
    | "history"
    | "seekMessage"
  >,
  placed: ReadonlySet<string> = noPlaced,
) {
  const [focusMessageId, setFocusMessageId] = useState(() =>
    readPageQuery("message"),
  );
  useEffect(() => {
    const read = () => setFocusMessageId(readPageQuery("message"));
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  const onMessageFocused = useCallback(() => {
    replacePageQuery({ message: "" });
    setFocusMessageId("");
  }, []);

  const { state, lines, sessionIds, shownSessionIds, history, seekMessage } =
    conversation;
  const question = focusMessageId.startsWith(questionPrefix);
  const found = Boolean(
    focusMessageId &&
    (question
      ? placed.has(focusMessageId)
      : lines.some((line) => line.id === focusMessageId)),
  );
  const split = focusMessageId.indexOf(":");
  const sessionId = split < 0 ? "" : focusMessageId.slice(0, split);
  const messageId = split < 0 ? "" : focusMessageId.slice(split + 1);
  const shown = Boolean(sessionId) && shownSessionIds.includes(sessionId);
  const olderPages = Boolean(sessionId && history.state.earlier[sessionId]);
  const missing = history.state.missingMessage === messageId;
  const busy = history.state.loadingEarlier;
  // A read back that failed ends the link's request (the history row offers
  // the person the retry) rather than asking again in a loop.
  const failed = history.state.earlierFailed;
  const { loadEarlier } = history;
  useEffect(() => {
    if (!focusMessageId || state !== "ready" || found || busy) return;
    if (failed) {
      onMessageFocused();
      return;
    }
    if (question || shown) {
      if (!question && olderPages && !missing) {
        seekMessage(messageId);
        return;
      }
      // Its part shows; its transcript may still be reading.
      const timer = window.setTimeout(onMessageFocused, focusWaitMs);
      return () => window.clearTimeout(timer);
    }
    if (sessionIds.has(sessionId)) {
      loadEarlier();
      return;
    }
    onMessageFocused();
  }, [
    busy,
    failed,
    focusMessageId,
    found,
    loadEarlier,
    messageId,
    missing,
    olderPages,
    onMessageFocused,
    question,
    seekMessage,
    sessionId,
    sessionIds,
    shown,
    state,
  ]);
  // The transcript is handed the message once what it shows has settled.
  const [settled, setSettled] = useState<unknown>();
  useEffect(() => {
    if (!found) return;
    const timer = window.setTimeout(() => setSettled(lines), settleMs);
    return () => window.clearTimeout(timer);
  }, [found, lines]);
  return {
    focusMessageId: found && settled === lines ? focusMessageId : "",
    onMessageFocused,
  };
}
