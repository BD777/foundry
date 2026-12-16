import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSession } from "@bd777/foundry-protocol";
import {
  ApiError,
  getAgentSessionEventsAfter,
  getAgentSessionEventsBefore,
  getAgentSessionEventsThrough,
  getAgentSessionThread,
  type WindowedAgentSession,
} from "../../api";
import {
  foundryStreamEpoch,
  foundryStreamOpened,
  isFoundryStreamOpen,
  onStreamLifecycle,
} from "../../stream";
import {
  agentSessionBehindActivity,
  agentSessionLacksDetails,
} from "../../lib/agent-session-events";
import {
  createTranscriptLoader,
  transcriptWindowEvents,
  type TranscriptLoadState,
  type TranscriptLoaderMemory,
  type TranscriptLoaderTransport,
} from "./transcript-loader";

export interface ChatTranscript {
  state: TranscriptLoadState;
  retry: () => void;
  /**
   * Reads the recent window again because the conversation changed (a
   * session joined it), after a running load (see TranscriptLoadReason).
   */
  reload: () => void;
  loadEarlier: () => void;
  /**
   * Reads back to a message the transcript has not loaded (see
   * createTranscriptLoader's seekMessage); state.missingMessage names one
   * the chat holds no more.
   */
  seekMessage: (messageId: string) => void;
  /** Shows sessions read apart (see createTranscriptLoader's include). */
  include: (sessions: WindowedAgentSession[]) => void;
}

/** Sessions whose transcript this tab loaded at least once. */
const loadedSessions = new Set<string>();

/**
 * Reads a conversation's sessions as a chat does: its recent window by
 * `loadRecent`, then each session's older pages, the way back to a message
 * and the events after a cursor from the session itself.
 */
export function sessionTranscriptTransport(
  loadRecent: TranscriptLoaderTransport["loadRecent"],
): TranscriptLoaderTransport {
  return {
    loadRecent,
    loadEarlier: (sessionId, before, signal) =>
      getAgentSessionEventsBefore(sessionId, before, {
        eventsLimit: transcriptWindowEvents,
        signal,
      }),
    // A compaction's row is named after its event (transcript-adapters).
    loadThrough: (sessionId, before, through, signal) =>
      getAgentSessionEventsThrough(
        sessionId,
        before,
        through.replace(/:compaction$/, ""),
        { eventsLimit: transcriptWindowEvents, signal },
      ).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    // A repair costs at most a window: more than that reloads it.
    loadAfter: (sessionId, after, signal) =>
      getAgentSessionEventsAfter(sessionId, after, {
        eventsLimit: transcriptWindowEvents,
        signal,
      }),
  };
}

/**
 * Keeps the selected chat's transcript loaded: a recent window first (once
 * the stream opened), older pages on request, and a repair load (the events
 * after those held, see createTranscriptLoader) after a server resync or a
 * connection that could not resume, when what was loaded predates it, or —
 * while live events are not arriving — a gap the session summary reveals;
 * never by aborting a running load. A connection that
 * resumes replays what it missed, so it needs no load.
 */
export function useChatTranscript({
  onLoaded,
  sessions,
  threadId,
  workspaceId,
  transport,
  memory,
}: {
  onLoaded: (sessions: AgentSession[]) => void;
  sessions: readonly AgentSession[];
  threadId?: string;
  workspaceId: string;
  transport?: TranscriptLoaderTransport;
  /**
   * Conversations whose sessions the caller keeps after leaving them: going
   * back to one reads nothing unless the stream resynced meanwhile (see
   * TranscriptLoaderOptions.memory).
   */
  memory?: TranscriptLoaderMemory;
}): ChatTranscript {
  const [streamOpen, setStreamOpen] = useState(isFoundryStreamOpen);
  const [state, setState] = useState<TranscriptLoadState>({
    loading: false,
    slow: false,
    failed: false,
    earlier: {},
    loadingEarlier: false,
    earlierFailed: false,
  });
  const latest = useRef({ onLoaded, workspaceId });
  latest.current = { onLoaded, workspaceId };
  const loaderRef =
    useRef<ReturnType<typeof createTranscriptLoader>>(undefined);
  loaderRef.current ??= createTranscriptLoader({
    transport:
      transport ??
      sessionTranscriptTransport((id, options) =>
        getAgentSessionThread(id, latest.current.workspaceId, {
          ...options,
          eventsLimit: transcriptWindowEvents,
        }),
      ),
    memory,
    onLoaded: (loaded: WindowedAgentSession[]) => {
      loaded.forEach((session) => loadedSessions.add(session.id));
      latest.current.onLoaded(loaded);
    },
    onState: setState,
    opened: foundryStreamOpened,
    epoch: foundryStreamEpoch,
  });
  const loader = loaderRef.current;
  const selection =
    threadId && workspaceId ? `${workspaceId}\n${threadId}` : "";

  useEffect(() => {
    if (!selection) return;
    // Selection resets the loader, including its paging cursors. Even a
    // cached transcript must restore those before older history is
    // reachable, unless the loader remembers them: then only a resync since
    // the visit it remembers asks for the events after them.
    if (loader.select(selection.split("\n")[1])) loader.request("resync");
    else loader.request("missing");
    return () => void loader.select(undefined);
  }, [loader, selection]);

  const missing = sessions.some(
    (session) =>
      session.events === undefined || !loadedSessions.has(session.id),
  );
  const stale =
    !missing &&
    sessions.some(
      (session) =>
        agentSessionLacksDetails(session) ||
        (!streamOpen && agentSessionBehindActivity(session)),
    );
  useEffect(() => {
    if (!selection) return;
    if (missing) loader.request("missing");
    else if (stale) loader.request("stale");
  }, [loader, selection, missing, stale]);

  useEffect(() => {
    if (!selection) return;
    setStreamOpen(isFoundryStreamOpen());
    return onStreamLifecycle({
      onError: () => setStreamOpen(false),
      onOpen: () => setStreamOpen(true),
      onResync: () => loader.request("resync"),
    });
  }, [loader, selection]);

  const retry = useCallback(() => loader.request("retry"), [loader]);
  const reload = useCallback(() => loader.request("reload"), [loader]);
  // A new cursor re-arms a viewport already at the top, including when a
  // returned page overlaps cached events and changes no rendered row.
  const loadEarlier = useCallback(
    () => loader.loadEarlier(),
    [loader, state.earlier],
  );
  // Changes with every state, so a caller waiting on the first load asks
  // again once it is shown.
  const seekMessage = useCallback(
    (messageId: string) => loader.seekMessage(messageId),
    [loader, state],
  );
  const include = useCallback(
    (sessions: WindowedAgentSession[]) => loader.include(sessions),
    [loader],
  );
  return { state, retry, reload, loadEarlier, seekMessage, include };
}
