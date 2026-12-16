import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentSession,
  ChatAttachment,
  ConversationBreak,
  PersonalAgentInboxEntry,
} from "@bd777/foundry-protocol";
import {
  actOnPersonalAgentInbox,
  cancelAgentSession,
  capturePersonalAgentInbox,
  startNewConversation,
} from "../../api";
import {
  assistantConversationBreaks,
  assistantInbox,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { serverErrorText } from "../../lib/errors";
import type { ConversationAnnotation } from "../../components/conversation/annotations";
import { sentAnnotation } from "../../components/conversation/annotations";
import {
  receivedAnnotations,
  sentPromptText,
} from "../../components/conversation/received-annotations";
import {
  assistantLines,
  assistantWorking,
  recentAssistantSessions,
  type AssistantLine,
  type assistantRuntime,
} from "./assistant-model";
import { isChannelInboxEntry } from "./channel-model";
import { useAssistantThreadSessions } from "./use-assistant-thread";

/** What a new conversation runs on; absent: its computer offers nothing. */
export type AssistantRuntime = NonNullable<ReturnType<typeof assistantRuntime>>;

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
 * The conversation with the assistant: its home (in the assistant's own
 * project and the ones it lived in before, formerWorkspaceIds), or an
 * item's (itemId). Both are read alike (useAssistantThreadSessions): the
 * newest sessions' latest events in one read, older ones on request, the
 * stream keeping them current, held for the tab so going back reads
 * nothing; the person's inbox beside it. A message continues the latest
 * session of the current project; after a quiet spell, or one that ended
 * badly, it starts a new one there (§7). The server makes the person's
 * sessions there the assistant's (role personal_agent).
 */
export function useAssistantConversation(
  assistantId: string | undefined,
  workspaceId: string,
  formerWorkspaceIds: readonly string[] = [],
  itemId?: string,
  holderSessionId?: string,
) {
  const former = formerWorkspaceIds.join("\n");
  const projects = useMemo(
    () => [workspaceId, ...former.split("\n").filter(Boolean)],
    [workspaceId, former],
  );
  // An item's conversation, inbox and breaks are read by the item and its
  // assistant, all at once: none waits for the assistant's own read (its
  // project). The home's are read in its projects, once known.
  const readable = itemId ? Boolean(assistantId) : Boolean(workspaceId);
  const inboxParams = { assistantId, itemId };
  const inboxRead = useLive(assistantInbox, inboxParams, {
    enabled: readable,
  });
  const setInbox = useLiveMutation(assistantInbox, inboxParams);
  const refreshInbox = useLiveRefresh(assistantInbox, inboxParams);
  const inbox = inboxRead.data ?? noInbox;
  // An item no assistant holds has none.
  const thread = useAssistantThreadSessions({
    assistantId,
    itemId,
    holderSessionId: itemId ? holderSessionId : undefined,
    projects: itemId ? undefined : projects,
    inbox,
    enabled: readable,
  });
  const [pending, setPending] = useState<PendingLine[]>([]);
  // Another conversation: what was being sent to the last one is not its.
  // An item's is the same whatever its assistant's project.
  const conversationProject = itemId ? "" : workspaceId;
  useEffect(() => setPending([]), [assistantId, itemId, conversationProject]);
  // Where the conversation went on in a fresh context, and why (DEV-336).
  // Unreadable breaks leave the dividers without their reasons.
  const breaksParams = { assistantId };
  const breaks =
    useLive(assistantConversationBreaks, breaksParams, {
      enabled: readable,
    }).data ?? noBreaks;
  const setBreaks = useLiveMutation(assistantConversationBreaks, breaksParams);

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

  // The sessions read and those only named before them.
  const sessionIds = useMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...thread.sessions.map((session) => session.id),
        ...thread.earlier.map((session) => session.id),
      ]),
    [thread.sessions, thread.earlier],
  );
  const ordered = useMemo(
    () =>
      recentAssistantSessions([...thread.sessions], Number.MAX_SAFE_INTEGER),
    [thread.sessions],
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
  const conversationBreaks = useMemo(
    () =>
      breaks.filter(
        (entry) =>
          sessionIds.has(entry.sessionId) &&
          (!entry.nextSessionId || sessionIds.has(entry.nextSessionId)),
      ),
    [breaks, sessionIds],
  );
  // Handoff rows name the sessions read and the helpers they started
  // (DEV-250).
  const knownSessions = useMemo(
    () => [...thread.sessions, ...thread.children],
    [thread.sessions, thread.children],
  );
  // What was read shows at once (a visit before read it); a first read
  // that fails says so until a retry succeeds. Until the inbox answers,
  // its failure is the conversation's too: they are read as one.
  const inboxFailed = inboxRead.error !== undefined && !inboxRead.data;
  const state: "loading" | "ready" | "failed" = inboxFailed
    ? "failed"
    : thread.sessions.length > 0 || (thread.loaded && !thread.error)
      ? "ready"
      : thread.error
        ? "failed"
        : "loading";
  const error =
    thread.error || (inboxFailed ? serverErrorText(inboxRead.error) : "");
  // A break asked for on the latest part and not yet taken by a message.
  const pendingBreak = latest
    ? conversationBreaks.find(
        (entry) => entry.sessionId === latest.id && !entry.nextSessionId,
      )
    : undefined;
  const { retry: retryThread } = thread;
  const retry = useCallback(async () => {
    retryThread();
    if (inboxRead.error !== undefined)
      await refreshInbox().catch(() => undefined);
  }, [retryThread, refreshInbox, inboxRead.error]);

  return {
    /** The sessions read and those named before them. */
    sessionIds,
    /** The sessions the page shows now, oldest first. */
    shownSessionIds: ordered.map((session) => session.id),
    state,
    error,
    lines,
    /** The sessions read and their helpers, for handoff rows. */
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
    /**
     * The transcript loading as a chat's does (its history row), and the
     * way to its older messages: older pages, then earlier sessions.
     */
    history: {
      state: thread.history,
      moreEarlier: thread.moreEarlier,
      loadEarlier: thread.loadEarlier,
      retry: thread.retry,
    },
    /** Reads back to a message of a session shown (a link to it). */
    seekMessage: thread.seekMessage,
    /** The person's new topic: the next message starts a fresh context. */
    async newTopic(): Promise<void> {
      if (itemId) return;
      const requested = await startNewConversation(assistantId);
      setBreaks((current = []) => [
        requested,
        ...current.filter((entry) => entry.sessionId !== requested.sessionId),
      ]);
    },
    /** Reads the conversation (and a failed inbox) again. */
    retry,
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
    },
    /** Stops the reply being written, not the work it handed off. */
    async stopReply(): Promise<void> {
      if (!latest) return;
      thread.upsert(await cancelAgentSession(latest.id));
    },
  };
}
