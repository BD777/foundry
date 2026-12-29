import { useCallback, useSyncExternalStore } from "react";
import type { AgentSession } from "@bd777/foundry-protocol";
import type { ConversationThreadRef, WindowedAgentSession } from "../../api";
import type { TranscriptLoaderMemory } from "../../components/conversation/transcript-loader";
import {
  continuesTurn,
  mergeAgentSessionEvent,
  mergeLoadedAgentSession,
} from "../../lib/agent-session-events";
import { isAssistantSession } from "../../lib/assistant-session";
import { onStreamEvent } from "../../stream";
import { assistantSessionEventTypes } from "./assistant-session-events";

/**
 * What this tab holds of one assistant conversation (the home, or an
 * item's): the sessions loaded (each with the events read and streamed
 * since), the earlier sessions only named, the helpers the loaded ones
 * started, and the sessions the stream announced that may belong to it.
 * Replaced, never changed, on every update.
 */
export interface AssistantThread {
  sessions: ReadonlyMap<string, AgentSession>;
  earlier: readonly ConversationThreadRef[];
  /** Sessions the loaded ones started, named without their transcripts. */
  children: readonly AgentSession[];
  /**
   * Sessions of the home's projects the stream announced that no read has
   * returned yet: the next read places them (or leaves them out).
   */
  announced: ReadonlySet<string>;
}

/** The conversation `itemId` names, or (none) the assistant's home. */
export function assistantThreadKey(
  assistantId: string | undefined,
  itemId: string | undefined,
): string {
  return itemId ? `item:${itemId}` : `home:${assistantId ?? ""}`;
}

/**
 * How many item conversations stay held after they were left; a home is
 * held for as long as the tab is.
 */
export const keptItemThreads = 8;

const empty: AssistantThread = {
  sessions: new Map(),
  earlier: [],
  children: [],
  announced: new Set(),
};
const threads = new Map<string, AssistantThread>();
/** The projects whose new sessions may join a home conversation, by key. */
const homeProjects = new Map<string, ReadonlySet<string>>();
/** Sessions announced once: a read that left them out was their answer. */
const asked = new Map<string, Set<string>>();
/** When the stream last changed each held session (see asOfStream). */
const streamedAt = new Map<string, number>();
const listeners = new Set<() => void>();
/** Ends following the stream; set while held conversations follow it. */
let unfollow: (() => void) | undefined;

/**
 * Where each held conversation's loader continues (older pages, catch-up
 * cursors): going back to it restores this instead of reading again.
 */
export const assistantTranscriptMemory: TranscriptLoaderMemory = new Map();

function changed() {
  for (const listener of listeners) listener();
}

function write(key: string, thread: AssistantThread) {
  threads.set(key, thread);
  changed();
}

/** A session of one of the home's projects that may be its conversation. */
function mayJoinHome(session: AgentSession): boolean {
  return (
    isAssistantSession(session) &&
    !session.channelOrigin &&
    !session.input?.channelOrigin &&
    session.workspaceAccess !== "read"
  );
}

function followSession(session: AgentSession) {
  for (const [key, thread] of threads) {
    const held = thread.sessions.get(session.id);
    if (held) {
      streamedAt.set(session.id, Date.now());
      const sessions = new Map(thread.sessions);
      sessions.set(session.id, mergeLoadedAgentSession(held, session));
      write(key, { ...thread, sessions });
      continue;
    }
    if (
      session.parentSessionId &&
      thread.sessions.has(session.parentSessionId)
    ) {
      write(key, {
        ...thread,
        children: [
          ...thread.children.filter((child) => child.id !== session.id),
          session,
        ],
      });
      continue;
    }
    if (
      homeProjects.get(key)?.has(session.workspaceId) &&
      mayJoinHome(session) &&
      !thread.announced.has(session.id) &&
      !asked.get(key)?.has(session.id) &&
      !thread.earlier.some((ref) => ref.id === session.id)
    )
      write(key, {
        ...thread,
        announced: new Set([...thread.announced, session.id]),
      });
  }
}

/**
 * The stream keeps every held conversation current, whether or not it is
 * shown: going back to one needs no read while the stream stays connected
 * (a resync is caught up by the loader, see assistantTranscriptMemory).
 */
function follow() {
  if (unfollow) return;
  const stops = assistantSessionEventTypes.map((type) =>
    onStreamEvent(type, followSession),
  );
  const stopEvents = onStreamEvent("agent_session_event", (event) => {
    for (const [key, thread] of threads) {
      const held = thread.sessions.get(event.sessionId);
      if (!held) continue;
      const sessions = new Map(thread.sessions);
      sessions.set(held.id, {
        ...held,
        ...(held.backgroundWaitSince && continuesTurn([event])
          ? { backgroundWaitSince: undefined }
          : {}),
        events: mergeAgentSessionEvent(held.events, event),
      });
      write(key, { ...thread, sessions });
    }
  });
  unfollow = () => {
    stops.forEach((stop) => stop());
    stopEvents();
    unfollow = undefined;
  };
}

/**
 * The conversation is shown now: it becomes the latest held, and the item
 * conversation left longest ago beyond keptItemThreads is let go with its
 * loader's memory. A home names the projects its new sessions start in.
 */
export function holdAssistantThread(
  key: string,
  projects?: readonly string[],
): void {
  follow();
  if (projects) homeProjects.set(key, new Set(projects));
  const thread = threads.get(key);
  threads.delete(key);
  threads.set(key, thread ?? empty);
  let items = [...threads.keys()].filter((id) => id.startsWith("item:"));
  for (const id of items) {
    if (items.length <= keptItemThreads) break;
    if (id === key) continue;
    threads.delete(id);
    asked.delete(id);
    assistantTranscriptMemory.delete(id);
    items = items.filter((item) => item !== id);
  }
  if (!thread) changed();
}

/**
 * A read that started at `startedAt` answers with the sessions as they were
 * then: the state the stream brought since (status, answer, activity) wins
 * over the read's, while what only a read brings (events, the first input)
 * is still taken from it.
 */
export function asOfStream<T extends AgentSession>(
  key: string,
  loaded: readonly T[],
  startedAt: number,
): T[] {
  const thread = threads.get(key);
  return loaded.map((session) => {
    const shown = thread?.sessions.get(session.id);
    if (!shown || (streamedAt.get(session.id) ?? -Infinity) < startedAt)
      return session;
    return {
      ...session,
      status: shown.status,
      completedAt: shown.completedAt,
      response: shown.response,
      error: shown.error,
      lastActivityAt: shown.lastActivityAt,
    };
  });
}

/** Sessions read for the conversation, merged into those held. */
export function addThreadSessions(
  key: string,
  loaded: readonly AgentSession[],
): void {
  const thread = threads.get(key) ?? empty;
  const sessions = new Map(thread.sessions);
  for (const session of loaded)
    sessions.set(
      session.id,
      mergeLoadedAgentSession(sessions.get(session.id), session),
    );
  write(key, {
    ...thread,
    sessions,
    earlier: thread.earlier.filter((ref) => !sessions.has(ref.id)),
    announced: new Set([...thread.announced].filter((id) => !sessions.has(id))),
  });
}

/**
 * What a thread read named besides the sessions it read: the earlier
 * sessions, and the helpers of those it read.
 */
export function setThreadNamed(
  key: string,
  read: {
    earlier: readonly ConversationThreadRef[];
    children?: AgentSession[];
  },
  sessions: readonly WindowedAgentSession[],
): void {
  const thread = threads.get(key) ?? empty;
  const returned = new Set(sessions.map((session) => session.id));
  const children = new Map(
    thread.children.map((child) => [child.id, child] as const),
  );
  for (const child of read.children ?? []) children.set(child.id, child);
  write(key, {
    ...thread,
    earlier: read.earlier.filter(
      (ref) => !thread.sessions.has(ref.id) && !returned.has(ref.id),
    ),
    children: [...children.values()],
  });
}

/**
 * The announced sessions a read is about to place, taken: one it leaves out
 * is not announced again.
 */
export function takeAnnounced(key: string): void {
  const thread = threads.get(key);
  if (!thread || thread.announced.size === 0) return;
  const taken = asked.get(key) ?? new Set<string>();
  for (const id of thread.announced) taken.add(id);
  asked.set(key, taken);
  write(key, { ...thread, announced: new Set() });
}

/** The conversation held for `key`, kept current as it changes. */
export function useAssistantThread(key: string): AssistantThread | undefined {
  const subscribe = useCallback((onChange: () => void) => {
    listeners.add(onChange);
    return () => listeners.delete(onChange);
  }, []);
  return useSyncExternalStore(subscribe, () => threads.get(key));
}

/**
 * Forgets every held conversation (a new account, a test) and stops
 * following the stream until one is shown again.
 */
export function clearAssistantThreads(): void {
  unfollow?.();
  threads.clear();
  homeProjects.clear();
  asked.clear();
  streamedAt.clear();
  assistantTranscriptMemory.clear();
  changed();
}
