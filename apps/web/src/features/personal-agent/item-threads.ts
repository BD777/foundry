import { useCallback, useSyncExternalStore } from "react";
import type { AgentSession } from "@bd777/foundry-protocol";
import type { TranscriptLoaderMemory } from "../../components/conversation/transcript-loader";
import {
  mergeAgentSessionEvent,
  mergeLoadedAgentSession,
} from "../../lib/agent-session-events";
import { onStreamEvent } from "../../stream";
import { assistantSessionEventTypes } from "./assistant-session-events";

/**
 * What this tab holds of one item's conversation: the sessions loaded (each
 * with the events read and streamed since) and the summaries of its earlier
 * sessions not read yet. Replaced, never changed, on every update.
 */
export interface ItemThread {
  sessions: ReadonlyMap<string, AgentSession>;
  earlier: readonly AgentSession[];
}

/** How many items' conversations stay held after they were left. */
export const keptItemThreads = 8;

const threads = new Map<string, ItemThread>();
const listeners = new Set<() => void>();
/** Ends following the stream; set while held conversations follow it. */
let unfollow: (() => void) | undefined;

/**
 * Where each held conversation's loader continues (older pages, catch-up
 * cursors): going back to an item restores it instead of reading again.
 */
export const itemTranscriptMemory: TranscriptLoaderMemory = new Map();

function changed() {
  for (const listener of listeners) listener();
}

function write(itemId: string, thread: ItemThread) {
  threads.set(itemId, thread);
  changed();
}

/**
 * The stream keeps every held conversation current, whether or not it is
 * shown: going back to one needs no read while the stream stays connected
 * (a resync is caught up by the loader, see itemTranscriptMemory).
 */
function follow() {
  if (unfollow) return;
  const stops = assistantSessionEventTypes.map((type) =>
    onStreamEvent(type, (session) => {
      for (const [itemId, thread] of threads) {
        const held = thread.sessions.get(session.id);
        if (!held) continue;
        const sessions = new Map(thread.sessions);
        sessions.set(session.id, mergeLoadedAgentSession(held, session));
        write(itemId, { ...thread, sessions });
      }
    }),
  );
  const stopEvents = onStreamEvent("agent_session_event", (event) => {
    for (const [itemId, thread] of threads) {
      const held = thread.sessions.get(event.sessionId);
      if (!held) continue;
      const sessions = new Map(thread.sessions);
      sessions.set(held.id, {
        ...held,
        events: mergeAgentSessionEvent(held.events, event),
      });
      write(itemId, { ...thread, sessions });
    }
  });
  unfollow = () => {
    stops.forEach((stop) => stop());
    stopEvents();
    unfollow = undefined;
  };
}

/**
 * The item is shown now: its conversation becomes the latest held, and the
 * one left longest ago beyond keptItemThreads is let go with its loader's
 * memory.
 */
export function holdItemThread(itemId: string): void {
  follow();
  const thread = threads.get(itemId);
  threads.delete(itemId);
  threads.set(itemId, thread ?? { sessions: new Map(), earlier: [] });
  for (const id of threads.keys()) {
    if (threads.size <= keptItemThreads) break;
    if (id === itemId) continue;
    threads.delete(id);
    itemTranscriptMemory.delete(id);
  }
  if (!thread) changed();
}

/** Sessions read for the item's conversation, merged into those held. */
export function addItemSessions(
  itemId: string,
  loaded: readonly AgentSession[],
): void {
  const thread = threads.get(itemId) ?? { sessions: new Map(), earlier: [] };
  const sessions = new Map(thread.sessions);
  for (const session of loaded)
    sessions.set(
      session.id,
      mergeLoadedAgentSession(sessions.get(session.id), session),
    );
  const read = new Set(sessions.keys());
  write(itemId, {
    sessions,
    earlier: thread.earlier.filter((session) => !read.has(session.id)),
  });
}

/** The summaries of the item's sessions before those its read returned. */
export function setItemEarlier(
  itemId: string,
  earlier: readonly AgentSession[],
): void {
  const thread = threads.get(itemId) ?? { sessions: new Map(), earlier: [] };
  write(itemId, {
    ...thread,
    earlier: earlier.filter((session) => !thread.sessions.has(session.id)),
  });
}

/** The conversation held for the item, kept current as it changes. */
export function useItemThread(itemId: string): ItemThread | undefined {
  const subscribe = useCallback((onChange: () => void) => {
    listeners.add(onChange);
    return () => listeners.delete(onChange);
  }, []);
  return useSyncExternalStore(subscribe, () => threads.get(itemId));
}

/**
 * Forgets every held conversation (a new account, a test) and stops
 * following the stream until one is shown again.
 */
export function clearItemThreads(): void {
  unfollow?.();
  threads.clear();
  itemTranscriptMemory.clear();
  changed();
}
