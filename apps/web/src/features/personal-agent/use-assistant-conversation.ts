import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  AgentSessionEvent,
  ChatAttachment,
  ConversationBreak,
  PersonalAgentInboxEntry,
} from "@bd777/foundry-protocol";
import {
  actOnPersonalAgentInbox,
  cancelAgentSession,
  capturePersonalAgentInbox,
  getAgentSession,
  startNewConversation,
} from "../../api";
import {
  assistantConversationBreaks,
  assistantConversationIndex,
  assistantInbox,
  ConversationMembershipError,
  useLive,
  useLiveMutation,
  useLiveRefresh,
  type AssistantConversationIndex,
} from "../../live";
import {
  mergeAgentSessionEvent,
  mergeLoadedAgentSession,
} from "../../lib/agent-session-events";
import { serverErrorText } from "../../lib/errors";
import type { ConversationAnnotation } from "../../components/conversation/annotations";
import { sentAnnotation } from "../../components/conversation/annotations";
import {
  receivedAnnotations,
  sentPromptText,
} from "../../components/conversation/received-annotations";
import { onStreamEvent } from "../../stream";
import {
  assistantLines,
  assistantWorking,
  isAssistantSession,
  recentAssistantSessions,
  type AssistantLine,
  type assistantRuntime,
} from "./assistant-model";
import { channelSessionIds, isChannelInboxEntry } from "./channel-model";
import { assistantSessionEventTypes } from "./assistant-session-events";
import { useItemConversationSessions } from "./use-item-conversation";

/** What a new conversation runs on; absent: its computer offers nothing. */
export type AssistantRuntime = NonNullable<ReturnType<typeof assistantRuntime>>;

/**
 * How many of the latest parts of the conversation (sessions) the home page
 * shows at first, and how many more each "earlier" adds.
 */
const shownSessions = 3;

export { failedReadRetryMs } from "../../live";

const noInbox: PersonalAgentInboxEntry[] = [];
const noBreaks: ConversationBreak[] = [];

interface PendingLine {
  clientId: string;
  text: string;
  at: string;
  attachments: ChatAttachment[];
  annotations?: ConversationAnnotation[];
}

/**
 * A read that began before the stream changed the session answers with an
 * older state of it: the stream's state (status, answer, activity) wins over
 * the read's, while what only a read brings (events, the first input) is
 * still taken from it (see mergeLoadedAgentSession).
 */
function readAsOf(
  shown: AgentSession | undefined,
  loaded: AgentSession,
  streamedAt: ReadonlyMap<string, number>,
  readStartedAt: number,
): AgentSession {
  if (!shown || (streamedAt.get(loaded.id) ?? -Infinity) < readStartedAt)
    return loaded;
  return {
    ...loaded,
    status: shown.status,
    completedAt: shown.completedAt,
    response: shown.response,
    error: shown.error,
    lastActivityAt: shown.lastActivityAt,
  };
}

function sentInputs(sessions: Iterable<AgentSession>): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    if (session.input?.id) ids.add(session.input.id);
    for (const event of session.events ?? [])
      if (event.message?.kind === "user") ids.add(event.message.id);
  }
  return ids;
}

/**
 * The sessions of `index` that make up this conversation (home, or the
 * item's), without a message channel's: those its indexes and the inbox
 * give to a channel.
 */
function conversationSessions(
  index: AssistantConversationIndex,
  inbox: readonly PersonalAgentInboxEntry[],
  itemId: string | undefined,
): AgentSession[] {
  const itemSessions = new Set(index.itemSessions);
  const channelSessions = channelSessionIds(index.channels, inbox);
  return index.listed.filter(
    (session) =>
      isAssistantSession(session) &&
      (itemId ? itemSessions.has(session.id) : !itemSessions.has(session.id)) &&
      !session.channelOrigin &&
      !session.input?.channelOrigin &&
      !channelSessions.has(session.id),
  );
}

/**
 * The conversation with the assistant: its latest sessions in the
 * assistant's own project and in the ones it lived in before it moved
 * (formerWorkspaceIds). Which sessions those are, and the person's inbox,
 * live/ keeps current (assistantConversationIndex, assistantInbox); the
 * parts shown are read in full and then followed on the stream. An item's
 * conversation (itemId) is read as a chat's instead, by the item
 * (useItemConversationSessions): its index and full reads are not used. A
 * message continues the latest session of the current project; after a
 * quiet spell, or one that ended badly, it starts a new one there (§7). The
 * server makes the person's sessions there the assistant's (role
 * personal_agent).
 */
export function useAssistantConversation(
  assistantId: string | undefined,
  workspaceId: string,
  formerWorkspaceIds: readonly string[] = [],
  itemId?: string,
  includeArchived = false,
) {
  const former = formerWorkspaceIds.join("\n");
  const workspaceIds = useMemo(
    () => [workspaceId, ...former.split("\n").filter(Boolean)],
    [workspaceId, former],
  );
  const indexParams = { assistantId, workspaceIds, itemId, includeArchived };
  const indexKey = assistantConversationIndex.key(indexParams);
  const indexRead = useLive(assistantConversationIndex, indexParams, {
    enabled: Boolean(workspaceId) && !itemId,
  });
  const markIndex = useLiveMutation(assistantConversationIndex, indexParams);
  const refreshEntry = useLiveRefresh(assistantConversationIndex, indexParams);
  const refreshIndex = useCallback(
    // A failure shows as the conversation's error.
    () =>
      workspaceId ? refreshEntry().catch(() => undefined) : Promise.resolve(),
    [workspaceId, refreshEntry],
  );
  // The index has sorted the sessions (membership holds its answer).
  const membershipTaken = useRef(false);
  const inboxParams = { assistantId, itemId };
  const inboxRead = useLive(assistantInbox, inboxParams, {
    enabled: Boolean(workspaceId),
  });
  const setInbox = useLiveMutation(assistantInbox, inboxParams);
  const refreshInbox = useLiveRefresh(assistantInbox, inboxParams);
  const inbox = inboxRead.data ?? noInbox;
  // Read by the item, not the assistant's project: it starts as soon as
  // the item's assistant is known. An item no assistant holds has none.
  const itemThread = useItemConversationSessions({
    assistantId,
    itemId: assistantId && itemId ? itemId : "",
    inbox,
  });
  // The conversation is read with the inbox, as one read: until the inbox
  // answers, its failure shows as the conversation's.
  const inboxLoaded = inboxRead.data !== undefined;
  // The conversation's reads again (the person's retry): its index, and the
  // inbox it is read with when that failed.
  const retryReads = useCallback(
    () =>
      Promise.all([
        refreshIndex(),
        inboxRead.error !== undefined && workspaceId
          ? refreshInbox().catch(() => undefined)
          : undefined,
      ]).then(() => undefined),
    [refreshIndex, refreshInbox, inboxRead.error, workspaceId],
  );
  const [sessions, setSessions] = useState<Map<string, AgentSession>>(
    () => new Map(),
  );
  // Every session of the assistant's projects, not only the three whose
  // transcripts the home shows: handoff rows name the helpers it started
  // and messaged (DEV-250).
  const [knownSessions, setKnownSessions] = useState<AgentSession[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<PendingLine[]>([]);
  // Where the conversation went on in a fresh context, and why (DEV-336).
  // Unreadable breaks leave the dividers without their reasons.
  const breaksParams = { assistantId };
  const breaks =
    useLive(assistantConversationBreaks, breaksParams, {
      enabled: Boolean(workspaceId),
    }).data ?? noBreaks;
  const setBreaks = useLiveMutation(assistantConversationBreaks, breaksParams);
  // How many parts the home shows; "earlier" raises it.
  const [shown, setShown] = useState(shownSessions);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const [conversationIds, setConversationIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Bumped by each index taken and when the conversation is reset: full
  // reads for an earlier one apply nothing.
  const applied = useRef(0);
  // The conversation was shown since it was last started over.
  const shownOnce = useRef(false);
  // The index's classification of the whole candidate snapshot, even
  // sessions beyond the displayed scope and window.
  const membership = useRef<{
    classified: ReadonlySet<string>;
    scoped: ReadonlySet<string>;
  }>({ classified: new Set(), scoped: new Set() });
  const loadingEvents = useRef(new Map<string, AgentSessionEvent[]>());
  const held = useRef(sessions);
  held.current = sessions;
  const inboxHeld = useRef(inbox);
  inboxHeld.current = inbox;
  // The sessions read in full. One learned otherwise (a create's or send's
  // reply, a stream announcement) comes without events, and its first
  // input's event is never streamed: only a read has it.
  const readInFull = useRef(new Set<string>());
  // When the stream last changed each session (see changedSince).
  const streamedAt = useRef(new Map<string, number>());

  const upsert = useCallback((session: AgentSession) => {
    streamedAt.current.set(session.id, Date.now());
    setSessions((current) => {
      const next = new Map(current);
      next.set(
        session.id,
        mergeLoadedAgentSession(current.get(session.id), session),
      );
      return next;
    });
    setKnownSessions((current) => {
      const index = current.findIndex((entry) => entry.id === session.id);
      if (index < 0) return [...current, session];
      const next = [...current];
      next[index] = mergeLoadedAgentSession(current[index], session);
      return next;
    });
  }, []);

  // Another conversation (assistant, project, item): start over.
  useEffect(() => {
    applied.current += 1;
    shownOnce.current = false;
    setState("loading");
    setError("");
    setSessions(new Map());
    setKnownSessions([]);
    setConversationIds(new Set());
    membership.current = { classified: new Set(), scoped: new Set() };
    membershipTaken.current = false;
    setPending([]);
    loadingEvents.current = new Map();
    readInFull.current = new Set();
    streamedAt.current.clear();
  }, [indexKey]);

  // Each answer of the index sorts the sessions and reads the latest parts
  // in full; the stream keeps them current from there.
  const index = indexRead.data;
  useEffect(() => {
    // A mark of failed full reads is no new answer: the index is read again.
    if (!index || index.detailFailed || !inboxLoaded) return;
    const run = ++applied.current;
    const current = () => run === applied.current;
    const startedAt = Date.now();
    const scoped = conversationSessions(index, inboxHeld.current, itemId);
    const scopedIds = new Set(scoped.map((session) => session.id));
    membership.current = { classified: index.classified, scoped: scopedIds };
    membershipTaken.current = true;
    setConversationIds(scopedIds);
    setKnownSessions(index.listed);
    const recent = recentAssistantSessions(scoped, shownRef.current);
    const events = new Map(
      recent.map(({ id }) => [id, loadingEvents.current.get(id) ?? []]),
    );
    loadingEvents.current = events;
    Promise.all(recent.map((session) => getAgentSession(session.id))).then(
      (loaded) => {
        if (!current()) return;
        loadingEvents.current = new Map();
        for (const session of loaded) readInFull.current.add(session.id);
        setSessions((current) => {
          const next = new Map<string, AgentSession>();
          for (const session of loaded) {
            const shown = current.get(session.id);
            const merged = mergeLoadedAgentSession(
              shown,
              readAsOf(shown, session, streamedAt.current, startedAt),
            );
            for (const event of events.get(session.id) ?? [])
              merged.events = mergeAgentSessionEvent(merged.events, event);
            next.set(session.id, merged);
          }
          return next;
        });
        shownOnce.current = true;
        setState("ready");
        setError("");
      },
      (reason: unknown) => {
        if (!current()) return;
        loadingEvents.current = new Map();
        setError(serverErrorText(reason));
        setState((state) => (state === "ready" ? state : "failed"));
        // Not shown yet: the index is read again shortly, and these parts
        // with it.
        if (!shownOnce.current)
          markIndex((held) => ({ ...held!, detailFailed: true }));
      },
    );
  }, [indexKey, index, inboxLoaded, itemId, markIndex]);

  // A failed read of the index shows until it is read again by itself.
  // Without the indexes no session may be shown as this conversation's.
  const indexError = indexRead.error ?? inboxRead.error;
  // A failed inbox read of a shown conversation shows until the inbox is
  // read again (the index's next answer clears its own failures).
  const inboxFailureShown = useRef(false);
  useEffect(() => {
    if (indexError === undefined) {
      if (inboxFailureShown.current) setError("");
      inboxFailureShown.current = false;
      return;
    }
    inboxFailureShown.current = indexRead.error === undefined;
    if (indexError instanceof ConversationMembershipError) {
      applied.current += 1;
      membership.current = { classified: new Set(), scoped: new Set() };
      membershipTaken.current = false;
      setConversationIds(new Set());
      setError(serverErrorText(indexError.reason));
      setState("failed");
      return;
    }
    setError(serverErrorText(indexError));
    setState((current) => (current === "ready" ? current : "failed"));
  }, [indexError]);

  // The inbox gave a message to a session the index has not sorted yet
  // (dispatch may have finished without a lifecycle event reaching this
  // tab): read the index again to place it.
  useEffect(() => {
    if (!inboxRead.data || !membershipTaken.current) return;
    if (
      inboxRead.data.some(
        (entry) =>
          !isChannelInboxEntry(entry) &&
          entry.sessionId &&
          !membership.current.scoped.has(entry.sessionId),
      )
    )
      void refreshIndex();
  }, [inboxRead.data, refreshIndex]);

  useEffect(() => {
    if (!workspaceId) return;
    const workspaces = new Set(workspaceIds);
    // A session the index has not sorted yet is read with it (live/).
    const stops = assistantSessionEventTypes.map((type) =>
      onStreamEvent(type, (session) => {
        if (
          !workspaces.has(session.workspaceId) ||
          !isAssistantSession(session) ||
          session.channelOrigin ||
          session.input?.channelOrigin ||
          !membership.current.scoped.has(session.id)
        )
          return;
        // Earlier parts are fetched only when the person opens them.
        if (
          !held.current.has(session.id) &&
          !loadingEvents.current.has(session.id)
        )
          return;
        upsert(session);
      }),
    );
    stops.push(
      onStreamEvent("agent_session_event", (event) => {
        if (!membership.current.scoped.has(event.sessionId)) return;
        loadingEvents.current.get(event.sessionId)?.push(event);
        setSessions((current) => {
          const session = current.get(event.sessionId);
          if (!session) return current;
          const next = new Map(current);
          next.set(session.id, {
            ...session,
            events: mergeAgentSessionEvent(session.events, event),
          });
          return next;
        });
      }),
    );
    return () => stops.forEach((stop) => stop());
  }, [workspaceId, workspaceIds, upsert]);

  const ownInbox = useMemo(
    () => inbox.filter((entry) => !isChannelInboxEntry(entry)),
    [inbox],
  );
  const waitingInbox = useMemo(
    () =>
      ownInbox
        .filter((entry) =>
          ["pending", "waiting", "dispatching"].includes(entry.status),
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    [ownInbox],
  );
  // The person's messages not answered yet. One the inbox already gave to a
  // session stays shown from the inbox until that session's read shows it:
  // a new session (a fresh context) is listed only by a later read.
  const unansweredInbox = useMemo(
    () =>
      ownInbox
        .filter(
          (entry) =>
            ["pending", "waiting", "dispatching"].includes(entry.status) ||
            (entry.status === "delivered" && !entry.resultStatus),
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    [ownInbox],
  );

  useEffect(() => {
    for (const id of sessions.keys()) {
      if (readInFull.current.has(id) || loadingEvents.current.has(id)) continue;
      readInFull.current.add(id);
      const reading = readInFull.current;
      const startedAt = Date.now();
      getAgentSession(id).then(
        (session) =>
          setSessions((current) => {
            const shown = current.get(id);
            if (!shown) return current;
            const next = new Map(current);
            next.set(
              id,
              mergeLoadedAgentSession(
                shown,
                readAsOf(shown, session, streamedAt.current, startedAt),
              ),
            );
            return next;
          }),
        () => reading.delete(id),
      );
    }
  }, [sessions]);

  // An item's conversation is its sessions as read: what the thread read
  // returned and the earlier parts the person asked for, each its latest
  // window first.
  const itemSessionIds = useMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...itemThread.sessions.map((session) => session.id),
        ...itemThread.earlier.map((session) => session.id),
      ]),
    [itemThread.sessions, itemThread.earlier],
  );
  const shownIds = itemId ? itemSessionIds : conversationIds;
  const ordered = useMemo(
    () =>
      itemId
        ? recentAssistantSessions(
            [...itemThread.sessions],
            Number.MAX_SAFE_INTEGER,
          )
        : recentAssistantSessions(
            [...sessions.values()].filter((session) =>
              conversationIds.has(session.id),
            ),
            shown,
          ),
    [itemId, itemThread.sessions, sessions, shown, conversationIds],
  );
  const shownInputs = useMemo(() => sentInputs(ordered), [ordered]);
  // A message the conversation shows is no longer pending: kept, it would
  // come back at the end whenever its input stopped being the latest.
  useEffect(() => {
    setPending((current) => {
      const waiting = current.filter((line) => !shownInputs.has(line.clientId));
      return waiting.length === current.length ? current : waiting;
    });
  }, [shownInputs]);
  const lines = useMemo<Array<AssistantLine & { clientId?: string }>>(
    () => [
      ...assistantLines(ordered),
      ...unansweredInbox
        .filter(
          (entry) =>
            !shownInputs.has(entry.inputId) &&
            !shownInputs.has(entry.messageId),
        )
        .map((entry) => ({
          id: `received:${entry.id}`,
          clientId: entry.messageId,
          role: "person" as const,
          text: sentPromptText(entry.text, entry.annotations),
          attachments: entry.attachments,
          annotations: receivedAnnotations(entry.annotations),
          at: entry.createdAt,
        })),
      ...pending
        .filter((line) => !shownInputs.has(line.clientId))
        .map((line) => ({
          id: `pending:${line.clientId}`,
          clientId: line.clientId,
          role: "person" as const,
          text: sentPromptText(line.text, line.annotations),
          attachments: line.attachments,
          annotations: line.annotations,
          at: line.at,
        })),
    ],
    [ordered, pending, shownInputs, unansweredInbox],
  );
  const latest = ordered[ordered.length - 1];
  // The parts before the ones shown, newest last.
  const earlier = useMemo(() => {
    const all = recentAssistantSessions(
      knownSessions.filter((session) => conversationIds.has(session.id)),
      Number.MAX_SAFE_INTEGER,
    );
    return all.slice(0, Math.max(0, all.length - shown));
  }, [knownSessions, conversationIds, shown]);
  const showEarlier = useCallback(() => {
    const more = earlier.slice(-shownSessions);
    setShown((count) => count + more.length);
    for (const session of more) upsert(session);
  }, [earlier, upsert]);
  const conversationBreaks = useMemo(
    () =>
      breaks.filter(
        (entry) =>
          shownIds.has(entry.sessionId) &&
          (!entry.nextSessionId || shownIds.has(entry.nextSessionId)),
      ),
    [breaks, shownIds],
  );
  const itemKnownSessions = useMemo(
    () => [...itemThread.sessions, ...itemThread.earlier],
    [itemThread.sessions, itemThread.earlier],
  );
  // An item's conversation shows what it holds at once (a visit before
  // read it); a first read that fails says so until a retry succeeds.
  const itemState: typeof state =
    itemThread.sessions.length > 0 || (itemThread.loaded && !itemThread.error)
      ? "ready"
      : itemThread.error
        ? "failed"
        : "loading";
  // A break asked for on the latest part and not yet taken by a message.
  const pendingBreak = latest
    ? conversationBreaks.find(
        (entry) => entry.sessionId === latest.id && !entry.nextSessionId,
      )
    : undefined;

  return {
    sessionIds: shownIds,
    /** The sessions the page shows now, oldest first. */
    shownSessionIds: ordered.map((session) => session.id),
    state: itemId ? itemState : state,
    error: itemId ? itemThread.error || error : error,
    lines,
    /**
     * Every session of the assistant's projects (an item's: its own), for
     * handoff rows.
     */
    knownSessions: itemId ? itemKnownSessions : knownSessions,
    /** The person's saved messages, to match a stopped turn's input. */
    inbox: ownInbox,
    waitingInbox,
    working: assistantWorking(ordered),
    /** The latest session: queued, it may wait for its offline computer. */
    latestSession: latest,
    /** The latest turn: changes when a message starts a new one. */
    latestTurnId: latest ? `${latest.id}:${latest.input?.id ?? ""}` : "",
    /** Where the conversation went on in a fresh context (DEV-336). */
    breaks: conversationBreaks,
    /** The fresh context the next message starts, when one is asked for. */
    pendingBreak,
    /** How many earlier parts the page does not show yet (home only). */
    earlierCount: itemId ? 0 : earlier.length,
    /** Shows the next earlier parts; their transcripts load in full. */
    showEarlier,
    /**
     * An item's transcript loading as a chat's is (its history row), and
     * the way to its older messages; undefined on the home.
     */
    itemHistory: itemId
      ? {
          state: itemThread.history,
          moreEarlier: itemThread.moreEarlier,
          loadEarlier: itemThread.loadEarlier,
          retry: itemThread.retry,
        }
      : undefined,
    /** The person's new topic: the next message starts a fresh context. */
    async newTopic(): Promise<void> {
      if (itemId) return;
      const requested = await startNewConversation(assistantId);
      setBreaks((current = []) => [
        requested,
        ...current.filter((entry) => entry.sessionId !== requested.sessionId),
      ]);
    },
    /** Reads the conversation again; resolves once it is read. */
    retry: itemId
      ? async () => {
          itemThread.retry();
          await retryReads();
        }
      : retryReads,
    async send(
      text: string,
      clientId: string,
      attachments: ChatAttachment[] = [],
      annotations: ConversationAnnotation[] = [],
      workspaceRef?: string,
    ): Promise<void> {
      setPending((current) => [
        ...current.filter((line) => line.clientId !== clientId),
        {
          annotations,
          at: new Date().toISOString(),
          attachments,
          clientId,
          text,
        },
      ]);
      try {
        const receipt = await capturePersonalAgentInbox(assistantId, {
          text,
          ...(itemId ? { itemId } : {}),
          ...(workspaceRef ? { workspaceRef } : {}),
          messageId: clientId,
          attachments: attachments.length ? attachments : undefined,
          annotations: annotations.length
            ? annotations.map(sentAnnotation)
            : undefined,
        });
        setInbox((current = []) => [
          ...current.filter((entry) => entry.id !== receipt.id),
          receipt,
        ]);
        setPending((current) =>
          current.filter((line) => line.clientId !== clientId),
        );
        void refreshIndex();
      } catch (reason) {
        setPending((current) =>
          current.filter((line) => line.clientId !== clientId),
        );
        throw reason;
      }
    },
    /**
     * One more attempt of a saved message whose turn ended without an
     * answer: the same inbox retry the Needs you item offers (DEV-267).
     */
    async retryInbox(entry: PersonalAgentInboxEntry): Promise<void> {
      const updated = await actOnPersonalAgentInbox(assistantId, entry.id, {
        action: "retry",
        revision: entry.revision,
        requestId: crypto.randomUUID(),
      });
      setInbox((current = []) => [
        ...current.filter((item) => item.id !== updated.id),
        updated,
      ]);
      void refreshIndex();
    },
    /** Stops the reply being written, not the work it handed off. */
    async stopReply(): Promise<void> {
      if (!latest) return;
      const stopped = await cancelAgentSession(latest.id);
      if (itemId) itemThread.upsert(stopped);
      else upsert(stopped);
    },
  };
}
