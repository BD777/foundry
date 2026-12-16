import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  PersonalAgentInboxEntry,
} from "@bd777/foundry-protocol";
import { getAgentSessionWindow, getItemConversationThread } from "../../api";
import { transcriptWindowEvents } from "../../components/conversation/transcript-loader";
import {
  sessionTranscriptTransport,
  useChatTranscript,
} from "../../components/conversation/use-transcript";
import { serverErrorText } from "../../lib/errors";
import { isChannelInboxEntry } from "./channel-model";
import {
  addItemSessions,
  holdItemThread,
  itemTranscriptMemory,
  setItemEarlier,
  useItemThread,
} from "./item-threads";

const noSessions: readonly AgentSession[] = [];

/**
 * The sessions of one item's conversation, loaded as a chat's are (DEV-422):
 * one read of its newest sessions' latest events (GET …/items/{id}/thread)
 * through the chat's transcript loader, older pages and earlier sessions on
 * request, the stream keeping them current. What was read stays held for
 * the tab (item-threads), so going back to an item shows it at once and
 * reads nothing. `itemId` empty: no item, nothing is read.
 */
export function useItemConversationSessions({
  assistantId,
  itemId,
  inbox,
}: {
  assistantId?: string;
  itemId: string;
  inbox: readonly PersonalAgentInboxEntry[];
}) {
  useEffect(() => {
    if (itemId) holdItemThread(itemId);
  }, [itemId]);
  const thread = useItemThread(itemId);
  const sessions = useMemo(
    () => (thread ? [...thread.sessions.values()] : noSessions),
    [thread],
  );
  const earlier = thread?.earlier ?? noSessions;
  const [loadError, setLoadError] = useState("");
  const latest = useRef({ assistantId, itemId });
  latest.current = { assistantId, itemId };
  const [transport] = useState(() =>
    sessionTranscriptTransport((threadId, { signal }) =>
      getItemConversationThread(latest.current.assistantId, threadId, {
        eventsLimit: transcriptWindowEvents,
        signal,
      }).then(
        (read) => {
          setLoadError("");
          setItemEarlier(threadId, read.earlier);
          return read.sessions;
        },
        (reason: unknown) => {
          if (!signal.aborted) setLoadError(serverErrorText(reason));
          throw reason;
        },
      ),
    ),
  );
  const transcript = useChatTranscript({
    onLoaded: (loaded) => addItemSessions(latest.current.itemId, loaded),
    sessions,
    threadId: itemId || undefined,
    // The item's sessions are read by the item, wherever they run.
    workspaceId: "item",
    transport,
    memory: itemTranscriptMemory,
  });

  // A message of the item that went to a session no read returned (the
  // assistant started a fresh one for it): the conversation is read again.
  const unread = inbox
    .filter(
      (entry) =>
        !isChannelInboxEntry(entry) &&
        entry.sessionId &&
        !thread?.sessions.has(entry.sessionId) &&
        !earlier.some((session) => session.id === entry.sessionId),
    )
    .map((entry) => entry.sessionId)
    .sort()
    .join("\n");
  const { include, loadEarlier: loadEarlierPage, retry, state } = transcript;
  const loaded = sessions.length > 0 || itemTranscriptMemory.has(itemId);
  // Those the inbox named when a read settled are not asked for again: a
  // session the read leaves out (a channel's) would be read in a loop.
  const settledUnread = useRef<string>(undefined);
  useEffect(() => {
    if (state.loading || !loaded) return;
    if (settledUnread.current === undefined || !unread) {
      settledUnread.current = unread;
      return;
    }
    if (unread === settledUnread.current) return;
    settledUnread.current = unread;
    retry();
  }, [unread, state.loading, loaded, retry]);

  // An earlier session is read with its newest window and then paged back
  // like the rest, once the sessions shown have no older page left.
  const [readingEarlier, setReadingEarlier] = useState(false);
  const pagesLeft = Object.keys(state.earlier).length > 0;
  const loadEarlier = useCallback(() => {
    if (pagesLeft) {
      loadEarlierPage();
      return;
    }
    const next = earlier.at(-1);
    if (!next || readingEarlier) return;
    setReadingEarlier(true);
    getAgentSessionWindow(next.id, { eventsLimit: transcriptWindowEvents })
      .then((page) => include([page]))
      .catch(() => {
        // The history row offers it again.
      })
      .finally(() => setReadingEarlier(false));
  }, [earlier, include, loadEarlierPage, pagesLeft, readingEarlier]);

  return {
    sessions,
    earlier,
    /** Read at least once (now or on an earlier visit). */
    loaded,
    /** Why the latest read failed, while it is retried. */
    error: state.failed ? loadError : "",
    history: {
      ...state,
      loadingEarlier: state.loadingEarlier || readingEarlier,
    },
    /** Older messages to offer: older pages, or earlier sessions. */
    moreEarlier: earlier.length > 0,
    loadEarlier,
    retry,
    seekMessage: transcript.seekMessage,
    /** A session's newer state (a stop's answer), shown at once. */
    upsert: (session: AgentSession) =>
      addItemSessions(latest.current.itemId, [session]),
  };
}
