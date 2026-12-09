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
  listItemConversationSessions,
  listPersonalAgentSessions,
  listPersonalAgentInbox,
  listMessageChannels,
  listConversationBreaks,
  startNewConversation,
} from "../../api";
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

/** What a new conversation runs on; absent: its computer offers nothing. */
export type AssistantRuntime = NonNullable<ReturnType<typeof assistantRuntime>>;

/**
 * How many of the latest parts of the conversation (sessions) the home page
 * shows at first, and how many more each "earlier" adds.
 */
const shownSessions = 3;
// A read running longer than this is taken as stuck and replaced.
const staleReadMs = 30_000;

/** How long a failed read waits before it is made again (DEV-287). */
export const failedReadRetryMs = 5000;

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
 * The conversation with the assistant: its latest sessions in the
 * assistant's own project and in the ones it lived in before it moved
 * (formerWorkspaceIds), read once and then followed on the stream. A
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
  const [sessions, setSessions] = useState<Map<string, AgentSession>>(
    () => new Map(),
  );
  // Every session of the assistant's projects, not only the three whose
  // transcripts the home shows: handoff rows name the helpers it started
  // and messaged (DEV-250).
  const [knownSessions, setKnownSessions] = useState<AgentSession[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [error, setError] = useState("");
  // Counts failed reads, so a failure that leaves the page failed is
  // scheduled again (see the effect below).
  const [failedReads, setFailedReads] = useState(0);
  const [pending, setPending] = useState<PendingLine[]>([]);
  const [inbox, setInbox] = useState<PersonalAgentInboxEntry[]>([]);
  // Where the conversation went on in a fresh context, and why (DEV-336).
  const [breaks, setBreaks] = useState<ConversationBreak[]>([]);
  const readBreaks = useCallback(
    () =>
      listConversationBreaks(assistantId).then(setBreaks, () => {
        // Unreadable breaks leave the dividers without their reasons.
      }),
    [assistantId],
  );
  // How many parts the home shows; "earlier" raises it.
  const [shown, setShown] = useState(shownSessions);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const [conversationIds, setConversationIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Bumped when the conversation is reset: a read of an earlier one applies
  // nothing.
  const readSequence = useRef(0);
  // The read under way; a read asked for meanwhile runs once after it.
  const reading = useRef<
    | {
        sequence: number;
        startedAt: number;
        again: boolean;
        done: Promise<void>;
      }
    | undefined
  >(undefined);
  // The membership read classifies the whole candidate snapshot, even
  // sessions beyond the displayed scope and window.
  const membership = useRef({
    classified: new Set<string>(),
    scoped: new Set<string>(),
  });
  const loadingEvents = useRef(new Map<string, AgentSessionEvent[]>());
  const mounted = useRef(false);
  const readInbox = useCallback(
    () => listPersonalAgentInbox(assistantId, itemId),
    [assistantId, itemId],
  );
  const held = useRef(sessions);
  held.current = sessions;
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

  const readOnce = useCallback(
    async (current: () => boolean) => {
      const startedAt = Date.now();
      try {
        const [listed, received] = await Promise.all([
          Promise.all([
            listPersonalAgentSessions(workspaceId, includeArchived),
            // A project it left may be gone; its conversations go with it.
            ...former
              .split("\n")
              .filter(Boolean)
              .map((id) =>
                listPersonalAgentSessions(id, includeArchived).catch(() => []),
              ),
          ]).then((workspaces) => workspaces.flat()),
          readInbox(),
        ]);
        // Read membership after the session list. A session first seen on the
        // stream stays out until these server indexes have classified it.
        const [itemSessions, channels] = await Promise.all([
          listItemConversationSessions(assistantId, itemId),
          itemId ? undefined : listMessageChannels(assistantId),
        ]).catch((reason: unknown) => {
          if (current()) {
            membership.current = { classified: new Set(), scoped: new Set() };
            setConversationIds(new Set());
            setState("failed");
          }
          throw reason;
        });
        if (!current()) return;
        const itemSessionsSet = new Set(itemSessions);
        const channelSessions = channelSessionIds(channels, received);
        const scoped = listed.filter(
          (session) =>
            isAssistantSession(session) &&
            (itemId
              ? itemSessionsSet.has(session.id)
              : !itemSessionsSet.has(session.id)) &&
            !session.channelOrigin &&
            !session.input?.channelOrigin &&
            !channelSessions.has(session.id),
        );
        const scopedIds = new Set(scoped.map((session) => session.id));
        membership.current = {
          classified: new Set(listed.map((session) => session.id)),
          scoped: scopedIds,
        };
        setInbox(received);
        setConversationIds(scopedIds);
        setKnownSessions(listed);
        void readBreaks();
        const recent = recentAssistantSessions(scoped, shownRef.current);
        const events = new Map(
          recent.map(({ id }) => [id, loadingEvents.current.get(id) ?? []]),
        );
        loadingEvents.current = events;
        const loaded = await Promise.all(
          recent.map((session) => getAgentSession(session.id)),
        );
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
        setState("ready");
        setError("");
      } catch (reason) {
        if (!current()) return;
        loadingEvents.current = new Map();
        setError(serverErrorText(reason));
        setFailedReads((count) => count + 1);
        setState((current) => (current === "ready" ? current : "failed"));
      }
    },
    [
      assistantId,
      workspaceId,
      former,
      itemId,
      includeArchived,
      readInbox,
      readBreaks,
    ],
  );

  // Reads do not cancel each other: on a slow server the inbox poll, the
  // stream and resyncs ask for reads faster than one ends, and each newer
  // read cancelling the older one left a new session unshown for minutes.
  // One read runs at a time; the requests made meanwhile share one more
  // read after it. Only a read stuck longer than staleReadMs is replaced.
  const read = useCallback((): Promise<void> => {
    if (!workspaceId || !mounted.current) return Promise.resolve();
    const running = reading.current;
    if (
      running?.sequence === readSequence.current &&
      Date.now() - running.startedAt < staleReadMs
    ) {
      running.again = true;
      return running.done;
    }
    const run = {
      sequence: readSequence.current,
      startedAt: Date.now(),
      again: true,
      done: Promise.resolve(),
    };
    const current = () =>
      reading.current === run && run.sequence === readSequence.current;
    reading.current = run;
    run.done = (async () => {
      try {
        while (run.again && current()) {
          run.again = false;
          run.startedAt = Date.now();
          await readOnce(current);
        }
      } finally {
        if (reading.current === run) reading.current = undefined;
      }
    })();
    return run.done;
  }, [workspaceId, readOnce]);

  useEffect(() => {
    mounted.current = true;
    setState("loading");
    setSessions(new Map());
    setKnownSessions([]);
    setConversationIds(new Set());
    membership.current = { classified: new Set(), scoped: new Set() };
    setPending([]);
    setInbox([]);
    setBreaks([]);
    readInFull.current = new Set();
    streamedAt.current.clear();
    void read();
    return () => {
      mounted.current = false;
      ++readSequence.current;
    };
  }, [read]);

  // A page that could not read its conversation (the network was down)
  // reads it again by itself: the stream resumes without a resync when the
  // outage was short, so nothing else would.
  useEffect(() => {
    if (state !== "failed") return;
    const timer = window.setTimeout(() => void read(), failedReadRetryMs);
    return () => window.clearTimeout(timer);
  }, [state, failedReads, read]);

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
  const needsInboxRefresh = unansweredInbox.length > 0;
  useEffect(() => {
    if (!needsInboxRefresh) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void readInbox().then(
        (received) => {
          if (cancelled) return;
          setInbox(received);
          // Dispatch may have finished without a lifecycle event reaching this
          // tab. Resolve the newly assigned session through the same scope check.
          if (
            received.some(
              (entry) =>
                !isChannelInboxEntry(entry) &&
                entry.sessionId &&
                !membership.current.scoped.has(entry.sessionId),
            )
          )
            void read();
        },
        () => {},
      );
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [readInbox, needsInboxRefresh, read]);

  useEffect(() => {
    if (!workspaceId) return;
    const workspaces = new Set([
      workspaceId,
      ...former.split("\n").filter(Boolean),
    ]);
    // A burst of lifecycle events should trigger one reconciliation.
    let reconcileTimer: number | undefined;
    const reconcile = () => {
      if (reconcileTimer !== undefined) return;
      reconcileTimer = window.setTimeout(() => {
        reconcileTimer = undefined;
        void read();
      }, 0);
    };
    const stops = assistantSessionEventTypes.map((type) =>
      onStreamEvent(
        type,
        (session) => {
          if (
            !workspaces.has(session.workspaceId) ||
            !isAssistantSession(session) ||
            session.channelOrigin ||
            session.input?.channelOrigin
          )
            return;
          if (!membership.current.classified.has(session.id)) {
            reconcile();
            return;
          }
          if (!membership.current.scoped.has(session.id)) return;
          // Earlier parts are fetched only when the person opens them.
          if (
            !held.current.has(session.id) &&
            !loadingEvents.current.has(session.id)
          )
            return;
          if (type === "agent_session_completed") void readBreaks();
          upsert(session);
        },
        { onResync: reconcile },
      ),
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
    return () => {
      window.clearTimeout(reconcileTimer);
      stops.forEach((stop) => stop());
    };
  }, [workspaceId, former, read, readBreaks, upsert]);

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

  const ordered = useMemo(
    () =>
      recentAssistantSessions(
        [...sessions.values()].filter((session) =>
          conversationIds.has(session.id),
        ),
        shown,
      ),
    [sessions, shown, conversationIds],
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
          conversationIds.has(entry.sessionId) &&
          (!entry.nextSessionId || conversationIds.has(entry.nextSessionId)),
      ),
    [breaks, conversationIds],
  );
  // A break asked for on the latest part and not yet taken by a message.
  const pendingBreak = latest
    ? conversationBreaks.find(
        (entry) => entry.sessionId === latest.id && !entry.nextSessionId,
      )
    : undefined;

  return {
    sessionIds: conversationIds,
    /** The sessions the page shows now, oldest first. */
    shownSessionIds: ordered.map((session) => session.id),
    state,
    error,
    lines,
    /** Every session of the assistant's projects, for handoff rows. */
    knownSessions,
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
    /** How many earlier parts the page does not show yet. */
    earlierCount: earlier.length,
    /** Shows the next earlier parts; their transcripts load in full. */
    showEarlier,
    /** The person's new topic: the next message starts a fresh context. */
    async newTopic(): Promise<void> {
      if (itemId) return;
      const requested = await startNewConversation(assistantId);
      setBreaks((current) => [
        requested,
        ...current.filter((entry) => entry.sessionId !== requested.sessionId),
      ]);
    },
    retry: read,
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
        setInbox((current) => [
          ...current.filter((entry) => entry.id !== receipt.id),
          receipt,
        ]);
        setPending((current) =>
          current.filter((line) => line.clientId !== clientId),
        );
        void read();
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
      setInbox((current) => [
        ...current.filter((item) => item.id !== updated.id),
        updated,
      ]);
      void read();
    },
    /** Stops the reply being written, not the work it handed off. */
    async stopReply(): Promise<void> {
      if (latest) upsert(await cancelAgentSession(latest.id));
    },
  };
}
