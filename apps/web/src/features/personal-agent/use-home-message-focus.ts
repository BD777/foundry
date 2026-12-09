import { useCallback, useEffect, useState } from "react";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import type { useAssistantConversation } from "./use-assistant-conversation";

/** How long a shown part may take to read before a link gives up on it. */
const focusWaitMs = 10_000;
/**
 * How long the conversation stays unchanged before the transcript scrolls:
 * the parts read in after the message would otherwise push it away.
 */
const settleMs = 600;

/**
 * A link to one message of the home conversation (`?message=<session>:<input>`,
 * DEV-414): the home opens earlier parts until the message's part shows, then
 * the transcript scrolls to it once the conversation has settled. A message
 * the conversation does not hold ends the link's request.
 */
export function useHomeMessageFocus(
  conversation: Pick<
    ReturnType<typeof useAssistantConversation>,
    "state" | "lines" | "sessionIds" | "shownSessionIds" | "showEarlier"
  >,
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

  const { state, lines, sessionIds, shownSessionIds, showEarlier } =
    conversation;
  const found = Boolean(
    focusMessageId && lines.some((line) => line.id === focusMessageId),
  );
  const sessionId = focusMessageId.slice(0, focusMessageId.indexOf(":"));
  const shown = Boolean(sessionId) && shownSessionIds.includes(sessionId);
  useEffect(() => {
    if (!focusMessageId || state !== "ready" || found) return;
    if (shown) {
      // Its part shows; its transcript may still be reading.
      const timer = window.setTimeout(onMessageFocused, focusWaitMs);
      return () => window.clearTimeout(timer);
    }
    if (sessionIds.has(sessionId)) {
      showEarlier();
      return;
    }
    onMessageFocused();
  }, [
    focusMessageId,
    found,
    onMessageFocused,
    sessionId,
    sessionIds,
    showEarlier,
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
