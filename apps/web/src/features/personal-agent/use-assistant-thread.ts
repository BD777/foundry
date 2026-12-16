import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  PersonalAgentInboxEntry,
} from "@bd777/foundry-protocol";
import { getAgentSessionWindow, getConversationThread } from "../../api";
import { transcriptWindowEvents } from "../../components/conversation/transcript-loader";
import {
  sessionTranscriptTransport,
  useChatTranscript,
} from "../../components/conversation/use-transcript";
import { serverErrorText } from "../../lib/errors";
import { isChannelInboxEntry } from "./channel-model";
import {
  addThreadSessions,
  asOfStream,
  assistantThreadKey,
  assistantTranscriptMemory,
  holdAssistantThread,
  setThreadNamed,
  takeAnnounced,
  useAssistantThread,
} from "./assistant-threads";

const noSessions: readonly AgentSession[] = [];
const noRefs: readonly { id: string; createdAt: string }[] = [];

/**
 * The sessions of one assistant conversation, loaded as a chat's are
 * (DEV-422, PA-31): one read of its newest sessions' latest events (GET
 * …/home-thread, or …/items/{id}/thread for an item's) through the chat's
 * transcript loader, older pages and earlier sessions on request, the
 * stream keeping them current. What was read stays held for the tab
 * (assistant-threads), so going back shows it at once and reads nothing.
 * A message the inbox gave to a session no read returned, or (the home) a
 * session the stream announced in its projects, reads the window again.
 * `enabled` false: nothing is read.
 */
export function useAssistantThreadSessions({
  assistantId,
  itemId,
  holderSessionId,
  projects,
  inbox,
  enabled,
}: {
  assistantId?: string;
  /** An item's conversation; absent: the assistant's home. */
  itemId?: string;
  /** The session holding the item now: one no read returned yet is read. */
  holderSessionId?: string;
  /** The home's projects, the current one first. */
  projects?: readonly string[];
  inbox: readonly PersonalAgentInboxEntry[];
  enabled: boolean;
}) {
  const key = assistantThreadKey(assistantId, itemId);
  const projectList = projects?.join("\n");
  useEffect(() => {
    if (enabled)
      holdAssistantThread(key, projectList?.split("\n").filter(Boolean));
  }, [enabled, key, projectList]);
  const thread = useAssistantThread(enabled ? key : "");
  const sessions = useMemo(
    () => (thread ? [...thread.sessions.values()] : noSessions),
    [thread],
  );
  const earlier = thread?.earlier ?? noRefs;
  const [loadError, setLoadError] = useState("");
  const latest = useRef({ assistantId, key });
  latest.current = { assistantId, key };
  const [transport] = useState(() => {
    const base = sessionTranscriptTransport((threadKey, { signal }) => {
      const startedAt = Date.now();
      takeAnnounced(threadKey);
      return getConversationThread(
        latest.current.assistantId,
        threadKey.startsWith("item:") ? threadKey.slice("item:".length) : "",
        { eventsLimit: transcriptWindowEvents, signal },
      ).then(
        (read) => {
          setLoadError("");
          const loaded = asOfStream(threadKey, read.sessions, startedAt);
          setThreadNamed(threadKey, read, loaded);
          return loaded;
        },
        (reason: unknown) => {
          if (!signal.aborted) setLoadError(serverErrorText(reason));
          throw reason;
        },
      );
    });
    const loadAfter = base.loadAfter!;
    return {
      ...base,
      loadAfter: (sessionId: string, after: string, signal: AbortSignal) => {
        const startedAt = Date.now();
        return loadAfter(sessionId, after, signal).then(
          (session) => asOfStream(latest.current.key, [session], startedAt)[0]!,
        );
      },
    };
  });
  const transcript = useChatTranscript({
    onLoaded: (loaded) => addThreadSessions(latest.current.key, loaded),
    sessions,
    threadId: enabled ? key : undefined,
    // The conversation's sessions are read by it, wherever they run.
    workspaceId: "assistant",
    transport,
    memory: assistantTranscriptMemory,
  });

  // A message that went to a session no read returned (the assistant
  // started a fresh one for it), or a new holder of the item (a signal
  // started its conversation): the conversation is read again.
  const unreadSession = (id: string | undefined): id is string =>
    Boolean(id) &&
    !thread?.sessions.has(id!) &&
    !earlier.some((session) => session.id === id);
  const unread = [
    ...inbox
      .filter((entry) => !isChannelInboxEntry(entry))
      .map((entry) => entry.sessionId),
    holderSessionId,
  ]
    .filter(unreadSession)
    .sort()
    .join("\n");
  const announced = thread?.announced.size ?? 0;
  const { include, loadEarlier: loadEarlierPage, reload, state } = transcript;
  const loaded =
    enabled && (sessions.length > 0 || assistantTranscriptMemory.has(key));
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
    reload();
  }, [unread, state.loading, loaded, reload]);
  // A session the stream announced in the home's projects: the next read
  // places it (takeAnnounced keeps one it leaves out from coming back).
  useEffect(() => {
    if (announced > 0 && loaded) reload();
  }, [announced, loaded, reload]);

  // An earlier session is read with its newest window and then paged back
  // like the rest, once the sessions shown have no older page left.
  const [readingEarlier, setReadingEarlier] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  const pagesLeft = Object.keys(state.earlier).length > 0;
  const loadEarlier = useCallback(() => {
    if (pagesLeft) {
      loadEarlierPage();
      return;
    }
    const next = earlier.at(-1);
    if (!next || readingEarlier) return;
    setReadingEarlier(true);
    setEarlierFailed(false);
    getAgentSessionWindow(next.id, { eventsLimit: transcriptWindowEvents })
      .then((page) => include([page]))
      // The history row offers it again.
      .catch(() => setEarlierFailed(true))
      .finally(() => setReadingEarlier(false));
  }, [earlier, include, loadEarlierPage, pagesLeft, readingEarlier]);

  return {
    sessions,
    earlier,
    /** Sessions the loaded ones started (helpers), named only. */
    children: thread?.children ?? noSessions,
    /** Read at least once (now or on an earlier visit). */
    loaded,
    /** Why the latest read failed, while it is retried. */
    error: state.failed ? loadError : "",
    history: {
      ...state,
      loadingEarlier: state.loadingEarlier || readingEarlier,
      earlierFailed: state.earlierFailed || earlierFailed,
    },
    /** Older messages to offer: older pages, or earlier sessions. */
    moreEarlier: earlier.length > 0,
    loadEarlier,
    retry: transcript.retry,
    seekMessage: transcript.seekMessage,
    /** A session's newer state (a stop's answer), shown at once. */
    upsert: (session: AgentSession) =>
      addThreadSessions(latest.current.key, [session]),
  };
}
