import {
  isSessionInputAnswerEventId,
  isTurnEndLabel,
  parseResponseStreamEventId,
  sessionEventLabels,
  transcriptHiddenProcessLabelKeys,
  type AgentSession,
  type AgentSessionEvent,
} from "@bd777/foundry-protocol";
import type { WindowedAgentSession } from "../api";
import { isProcessLabel } from "./process-labels";
import {
  appendAgentEvent,
  normalizeAgentEvents,
  reconcileAgentEvents,
} from "./agent-event-log";

export function shouldDisplayAgentSessionEvent(
  event: AgentSessionEvent,
): boolean {
  // Task lifecycle, the side panel's state and bookkeeping a worker records
  // after an answer: known by its label too, so one that arrives without its
  // metadata never becomes a step of its own.
  if (isProcessLabel(event.label, ...transcriptHiddenProcessLabelKeys)) {
    return false;
  }
  // Timer and background-work snapshots drive the side panel only; they are
  // not chat.
  if (event.metadata?.timerSnapshot || event.metadata?.backgroundTaskSnapshot) {
    return false;
  }
  if (!event.message && event.metadata?.accountUsage) return false;
  // A tool frame belongs to its tool's step (see sessionTranscriptEntries).
  if (event.metadata?.toolFrame) return false;
  // Recorded files fill the side panel.
  if (event.metadata?.sessionFile) {
    return false;
  }
  // A model request's final tokens belong to its steps, not a step of its own.
  if (event.metadata?.requestUsage) {
    return false;
  }
  if (event.level === "info" && isTurnEndLabel(event.label)) {
    return false;
  }
  return true;
}

export function isMatchingResponseStreamEvent(
  candidate: AgentSessionEvent,
  incoming: AgentSessionEvent,
): boolean {
  if (candidate.message || incoming.message) {
    return (
      candidate.message?.kind === "assistant" &&
      incoming.message?.kind === "assistant" &&
      candidate.message.id === incoming.message.id &&
      candidate.sessionId === incoming.sessionId
    );
  }
  if (
    candidate.label !== sessionEventLabels.responseStream ||
    incoming.label !== sessionEventLabels.responseStream
  ) {
    return false;
  }
  if (candidate.id === incoming.id) {
    return true;
  }
  // An input's recorded answer answers that input alone.
  if (
    isSessionInputAnswerEventId(candidate.id) ||
    isSessionInputAnswerEventId(incoming.id)
  ) {
    return false;
  }
  const incomingOrder = parseResponseStreamEventId(incoming.id)?.ordinal;
  if (incomingOrder === undefined) {
    return true;
  }
  return (
    incomingOrder === 1 &&
    parseResponseStreamEventId(candidate.id)?.ordinal === undefined &&
    candidate.sessionId === incoming.sessionId
  );
}

/** Adds one live event in O(1) amortized time; see agent-event-log. */
export function mergeAgentSessionEvent(
  events: AgentSessionEvent[] | undefined,
  incoming: AgentSessionEvent,
): AgentSessionEvent[] {
  return appendAgentEvent(events, incoming);
}

/** Collapses persisted response snapshots and repeated ids, in one pass. */
export function normalizeAgentSessionEvents(
  events: AgentSessionEvent[] | undefined,
): AgentSessionEvent[] {
  return normalizeAgentEvents(events);
}

function isTerminalStatus(status: AgentSession["status"] | undefined): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

function isResponseLike(event: AgentSessionEvent): boolean {
  return event.message
    ? event.message.kind === "assistant"
    : event.label === sessionEventLabels.responseStream;
}

/** The input a response event answers: its dispatch is `<session>_<input>`. */
function responseEventInputId(
  sessionId: string,
  eventId: string,
): string | undefined {
  const dispatchId = parseResponseStreamEventId(eventId)?.dispatchId;
  const prefix = `${sessionId}_`;
  return dispatchId?.startsWith(prefix)
    ? dispatchId.slice(prefix.length)
    : undefined;
}

const displayed = new WeakMap<
  AgentSessionEvent[],
  {
    response: string;
    inputId: string;
    status: string;
    events: AgentSessionEvent[];
  }
>();

/**
 * The events a transcript shows. Never stored: `session.response` can be a
 * previous turn's answer (the server keeps it while a new turn runs, and a
 * missed completion leaves it stale), so it never rewrites an event. It only
 * stands in for a finished session's answer when the current input has no
 * response event of its own, every response event is tied to an input, and
 * the text is not an earlier turn's answer.
 */
export function agentSessionDisplayEvents(
  session: AgentSession,
): AgentSessionEvent[] {
  const events = normalizeAgentEvents(session.events);
  const response = session.response?.trim() ?? "";
  const inputId = session.input?.id ?? "";
  const status = session.status ?? "";
  const cached = displayed.get(events);
  if (
    cached &&
    cached.response === response &&
    cached.inputId === inputId &&
    cached.status === status
  ) {
    return cached.events;
  }
  const synthesized = terminalResponseEvent(session, events, response);
  const result = synthesized ? [...events, synthesized] : events;
  displayed.set(events, { response, inputId, status, events: result });
  return result;
}

function terminalResponseEvent(
  session: AgentSession,
  events: AgentSessionEvent[],
  response: string,
): AgentSessionEvent | undefined {
  if (!response || !isTerminalStatus(session.status)) return undefined;
  const inputId = session.input?.id;
  const responses = events.filter(isResponseLike);
  if (responses.length > 0) {
    if (!inputId) return undefined;
    for (const event of responses) {
      const answers = responseEventInputId(session.id, event.id);
      // An answer that cannot be tied to its input, or the current input's
      // own answer: the events already say everything.
      if (answers === undefined || answers === inputId) return undefined;
      // An earlier turn's answer: the response is stale.
      if ((event.message?.text ?? event.detail).trim() === response)
        return undefined;
    }
  }
  return {
    at: session.completedAt || session.startedAt || "",
    detail: response,
    id: inputId
      ? `evt_${session.id}_${inputId}_response_stream_final`
      : `evt_${session.id}_response_stream_final`,
    label: sessionEventLabels.responseStream,
    level: "info",
    sessionId: session.id,
  };
}

/** A session as a transcript shows it; see agentSessionDisplayEvents. */
export function normalizeAgentSessionForDisplay(
  session: AgentSession,
): AgentSession {
  if (session.events === undefined) {
    return session;
  }
  const events = agentSessionDisplayEvents(session);
  return events === session.events ? session : { ...session, events };
}

/**
 * Merges a session payload (SSE, a POST reply, a list refresh, a transcript
 * load) into the one shown. Events are reconciled append-only: a payload
 * adds and updates events but never removes one already shown, so an older
 * snapshot cannot erase a newer steer. A payload without events keeps the
 * events shown. Display normalization is never stored.
 */
export function mergeLoadedAgentSession(
  existing: AgentSession | undefined,
  incoming: AgentSession,
): AgentSession {
  return keepWholePrompt(existing, mergeSessionPayload(existing, incoming));
}

/**
 * A list read carries the input's prompt cut to a preview
 * (`input.promptTruncated`). The input already held whole (a send's reply,
 * a session read) stays whole through it.
 */
function keepWholePrompt(
  existing: AgentSession | undefined,
  merged: AgentSession,
): AgentSession {
  const held = existing?.input;
  if (
    !merged.input?.promptTruncated ||
    !held ||
    held.promptTruncated ||
    held.id !== merged.input.id
  )
    return merged;
  const input = { ...merged.input, prompt: held.prompt };
  delete input.promptTruncated;
  return { ...merged, input };
}

function mergeSessionPayload(
  existing: AgentSession | undefined,
  incoming: AgentSession,
): AgentSession {
  if (!existing) {
    return incoming.events === undefined
      ? incoming
      : { ...incoming, events: normalizeAgentEvents(incoming.events) };
  }
  if (incoming.events !== undefined) {
    const merged: WindowedAgentSession = {
      ...incoming,
      events: reconcileAgentEvents(existing.events, incoming.events),
    };
    // A page of older events brings no panel: the one held stays.
    const panel =
      (incoming as WindowedAgentSession).panel ??
      (existing as WindowedAgentSession).panel;
    if (panel) merged.panel = panel;
    return merged;
  }
  if (!agentSessionHasDetails(existing)) {
    return incoming;
  }
  return {
    ...existing,
    ...incoming,
    // An error belongs to a failed run: a summary of that run may omit it,
    // but a session that runs again (or ended otherwise) cleared it.
    error:
      incoming.error ||
      (incoming.status === "failed" ? existing.error : undefined),
    events: existing.events,
    input:
      incoming.input?.id === existing.input?.id && existing.input
        ? {
            ...existing.input,
            ...incoming.input,
            importedContext:
              incoming.input?.importedContext || existing.input.importedContext,
            profileTransitionNote:
              incoming.input?.profileTransitionNote ||
              existing.input.profileTransitionNote,
          }
        : incoming.input,
    // List summaries carry no response. The kept one only answers "is this
    // session's detail loaded"; a transcript never shows it over events.
    response: incoming.response || existing.response,
    // A session without one holds no timers any more.
    scheduled: incoming.scheduled,
    // One without it is at work again (DEV-433).
    backgroundWaitSince: incoming.backgroundWaitSince,
  };
}

/**
 * Whether these live events say that an agent whose turn only waited for
 * background work goes on (store.ContinuesTurnLabels). The server's own word
 * follows them; a page that missed it must not show a working agent as idle.
 */
export function continuesTurn(events: readonly AgentSessionEvent[]): boolean {
  return events.some(
    (event) =>
      event.label === sessionEventLabels.steeredIntoTurn ||
      isProcessLabel(event.label, "requestingModel"),
  );
}

export function agentSessionNeedsDetails(session: AgentSession): boolean {
  return (
    agentSessionLacksDetails(session) || agentSessionBehindActivity(session)
  );
}

/**
 * What is shown is missing outright: no transcript at all, or a finished
 * session without its answer or error.
 */
export function agentSessionLacksDetails(session: AgentSession): boolean {
  if (session.events === undefined) {
    return true;
  }
  return (
    isTerminalStatus(session.status) && !session.response && !session.error
  );
}

/**
 * The session reports activity newer than its newest event shown. A sign of
 * missed events only while live events are not arriving: with the stream
 * delivering, they arrive (or the server says resync), and the times of a
 * summary and of the events need not match exactly.
 */
export function agentSessionBehindActivity(session: AgentSession): boolean {
  if (session.events === undefined || isTerminalStatus(session.status)) {
    return false;
  }
  const lastActivityAt = Date.parse(session.lastActivityAt ?? "");
  const latestEventAt = latestEventTime(session.events);
  return (
    Number.isFinite(lastActivityAt) &&
    (!Number.isFinite(latestEventAt) || lastActivityAt > latestEventAt)
  );
}

/** A terminal list projection whose response has not been hydrated yet. */
export function agentSessionIsAwaitingDetails(session: AgentSession): boolean {
  return (
    session.events === undefined &&
    !session.response &&
    !session.error &&
    (session.status === "completed" ||
      session.status === "failed" ||
      session.status === "canceled")
  );
}

function agentSessionHasDetails(session: AgentSession): boolean {
  return Boolean(
    session.events !== undefined ||
    session.response ||
    session.error ||
    session.input?.importedContext ||
    session.input?.profileTransitionNote,
  );
}

function latestEventTime(events: readonly AgentSessionEvent[]): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at > latest) latest = at;
  }
  return latest;
}
