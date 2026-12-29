import { runtimeMeta } from "../../../components/agent-runtime/runtime-mark";
import {
  type ModelRequestUsage,
  type AgentSession,
  type AgentSubagentTranscript,
  type SessionFileRecord,
  nativeQuestionItemId,
  sessionEventLabels,
} from "@bd777/foundry-protocol";
import {
  agentSessionDisplayEvents,
  shouldDisplayAgentSessionEvent,
} from "../../../lib/agent-session-events";
import { isSessionWorking } from "../../../lib/session-status";
import { stripAnnotationWrapper } from "../../../components/conversation/annotations";
import { shouldDisplayResponseEvent } from "./subagent-response-filter";
import { settledFileReferences } from "./pending-file-references";
import type { ChatViewMessage } from "../chat-types";
import {
  laterRequestUsage,
  type TranscriptEntry,
} from "./transcript-projection";
import { i18n } from "../../../i18n";

/** Transcript entries for messages already shaped for the view. */
export function viewMessageEntries(
  messages: ChatViewMessage[],
  prefix: string,
): TranscriptEntry[] {
  return messages.map((message, index) => ({
    ...message,
    id: message.id ?? `${prefix}:${index}`,
    kind:
      message.role === "user"
        ? "user"
        : message.kind === "tool"
          ? "context"
          : message.kind === "process"
            ? "status"
            : message.kind === "boundary" || message.kind === "failure"
              ? message.kind
              : "assistant",
  }));
}

/**
 * A model request's final tokens arrive after its steps. Steps that already
 * name the request take its prompt counts and the larger output
 * (laterRequestUsage); otherwise the request's steps are
 * the latest ones, unless it ended with an answer (then the turn's footer
 * covers it).
 */
/** Entries by the model request they name, indexed as entries are added. */
class RequestUsageIndex {
  private byRequest = new Map<string, TranscriptEntry[]>();
  private indexed = 0;
  private readonly entries: TranscriptEntry[];

  constructor(entries: TranscriptEntry[]) {
    this.entries = entries;
  }

  named(requestId: string): TranscriptEntry[] {
    for (; this.indexed < this.entries.length; this.indexed += 1) {
      this.add(this.entries[this.indexed]!);
    }
    return this.byRequest.get(requestId) ?? [];
  }

  add(entry: TranscriptEntry): void {
    const requestId = entry.requestUsage?.requestId;
    if (!requestId) return;
    const list = this.byRequest.get(requestId);
    if (!list) this.byRequest.set(requestId, [entry]);
    else if (!list.includes(entry)) list.push(entry);
  }
}

function applyRequestUsage(
  entries: TranscriptEntry[],
  index: RequestUsageIndex,
  pendingAnswer: TranscriptEntry | undefined,
  usage: ModelRequestUsage,
): void {
  const named = index.named(usage.requestId);
  for (const entry of named)
    entry.requestUsage = laterRequestUsage(entry.requestUsage!, usage);
  if (named.length > 0 || pendingAnswer) return;
  const last = entries[entries.length - 1];
  if (last && processEntryKinds.has(last.kind) && !last.requestUsage) {
    last.requestUsage = usage;
    index.add(last);
  }
}

const processEntryKinds = new Set<TranscriptEntry["kind"]>([
  "reasoning",
  "commentary",
  "tool",
  "context",
  "status",
]);

/** Translate the managed event envelope; new events can supply typed messages. */
export function sessionTranscriptEntries(
  session: AgentSession,
  suppressedFingerprints: ReadonlySet<string> = new Set(),
): TranscriptEntry[] {
  const events = agentSessionDisplayEvents(session).filter(
    (event) =>
      event.message ||
      event.metadata?.turnUsage ||
      event.metadata?.requestUsage ||
      event.metadata?.contextUsage ||
      event.metadata?.sessionFile ||
      event.metadata?.toolFrame ||
      event.metadata?.fileReferences ||
      shouldDisplayAgentSessionEvent(event),
  );
  const terminalId = [...events]
    .reverse()
    .find((event) =>
      event.message
        ? event.message.kind === "assistant"
        : event.label === sessionEventLabels.responseStream,
    )?.id;
  const entries: TranscriptEntry[] = [];
  // Commentary deltas are cumulative snapshots of a native message, just
  // like answers. Keep its position/step identity while updating its text.
  const commentary = new Map<string, TranscriptEntry>();
  const usageIndex = new RequestUsageIndex(entries);
  let response: TranscriptEntry | undefined;
  // Files are counted per turn (input) and shown on the turn's last answer.
  let turnId = session.id;
  const turnFiles = new Map<string, Set<string>>();
  // Each recorded path's latest op: a pending link settles on its file.
  const recordedFiles = new Map<string, SessionFileRecord["op"]>();
  const lastAnswer = new Map<string, TranscriptEntry>();
  // Each tool call's latest step, which its screenshots join.
  const toolSteps = new Map<string, TranscriptEntry>();
  const flushResponse = () => {
    if (response) {
      entries.push(response);
      lastAnswer.set(turnId, response);
    }
    response = undefined;
  };
  // The latest compaction's divider, until a request after it tells what
  // the context holds now (Codex reports no count with the compaction).
  let compacted: TranscriptEntry | undefined;
  for (const event of events) {
    const contextUsage = event.metadata?.contextUsage;
    if (contextUsage) {
      // A compaction is a divider where it happened (DEV-083); the other
      // context reports only feed the status line.
      if (contextUsage.compaction) {
        flushResponse();
        const postTokens =
          contextUsage.compaction.postTokens ?? contextUsage.inputTokens;
        compacted = {
          id: `agent-session:${session.id}:${event.id}:compaction`,
          at: event.at,
          kind: "boundary",
          text: "",
          compaction: {
            ...contextUsage.compaction,
            ...(postTokens ? { postTokens } : {}),
          },
        };
        entries.push(compacted);
      } else if (
        compacted?.compaction &&
        compacted.compaction.postTokens === undefined &&
        contextUsage.inputTokens
      ) {
        compacted.compaction = {
          ...compacted.compaction,
          postTokens: contextUsage.inputTokens,
        };
        compacted = undefined;
      }
      continue;
    }
    const sessionFile = event.metadata?.sessionFile;
    if (sessionFile) {
      const id = sessionFile.inputId ?? session.id;
      const paths = turnFiles.get(id) ?? new Set<string>();
      paths.add(sessionFile.path);
      turnFiles.set(id, paths);
      recordedFiles.set(sessionFile.path, sessionFile.op);
      continue;
    }
    // A screenshot joins its tool's step, the latest of that call.
    const toolFrame = event.metadata?.toolFrame;
    if (toolFrame) {
      const step = toolSteps.get(toolFrame.callId);
      if (step)
        step.frames = [
          ...(step.frames ?? []),
          { ...toolFrame, sessionId: session.id },
        ];
      continue;
    }
    if (event.label === sessionEventLabels.userMessage && event.message?.id) {
      flushResponse();
      turnId = event.message.id;
    }
    const isResponse = event.message
      ? event.message.kind === "assistant"
      : event.label === sessionEventLabels.responseStream;
    const id = `agent-session:${session.id}:${event.message?.id ?? event.id}`;
    if (isResponse) {
      const value = event.message?.text ?? event.detail;
      if (
        shouldDisplayResponseEvent(
          event,
          value,
          terminalId,
          suppressedFingerprints,
        )
      ) {
        // Legacy snapshots update a contiguous answer. Typed identities allow
        // consecutive independent answers without guessing from their text;
        // a question is a record of its own, never a snapshot to update.
        if (
          (event.message || response?.questions?.length) &&
          response &&
          response.id !== id
        )
          flushResponse();
        response = {
          ...event.message,
          id,
          at: event.message?.at ?? event.at,
          kind: "assistant",
          text: value,
          // An answer to these questions names the native item they came
          // in: the id after the turn's input id ("<input>/<call id>").
          ...(event.message?.questions?.length
            ? {
                questionItemId: nativeQuestionItemId(event.message.id),
                ...(event.message.delivery
                  ? { questionDelivery: event.message.delivery }
                  : {}),
              }
            : {}),
        };
      }
      continue;
    }
    // A timer's firing, or the agent continuing on its own after background
    // work: a divider, then the answer it gave (with its usage).
    const timerFire = event.metadata?.timerFire;
    // A run the agent starts on its own (a timer's, or its follow-up after
    // background work) is published as it starts (for the panel and the
    // chat's status), then with its answer: the transcript shows it once it
    // ended, where its answer lands. A follow-up that ended without an
    // answer or error (a message took it over, its process ended) only
    // closes that run.
    if (
      timerFire &&
      event.label !== sessionEventLabels.userMessage &&
      (!timerFire.completedAt ||
        (timerFire.origin === "background" &&
          !timerFire.response &&
          event.level !== "error"))
    )
      continue;
    if (timerFire) {
      flushResponse();
      // A timer fired when its run started (a prompt the device sent to
      // resume the session is an input: when it was sent); Claude continued
      // after background work when it answered.
      const firedAtText =
        timerFire.origin === "scheduled"
          ? timerFire.startedAt || timerFire.completedAt
          : timerFire.completedAt || timerFire.startedAt;
      const shortTime = (text?: string) => {
        const date = text ? new Date(text) : undefined;
        return date && !Number.isNaN(date.getTime())
          ? date.toLocaleString(i18n.language, {
              hour12: false,
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            })
          : "";
      };
      const when = shortTime(firedAtText);
      // A timer its device delivered late, once (it was missed while
      // nothing ran the session): when it was due.
      const caughtUp =
        timerFire.catchUp && shortTime(timerFire.scheduledFor)
          ? i18n.t("chat:transcript.timerCaughtUp", {
              due: shortTime(timerFire.scheduledFor),
            })
          : "";
      const background = timerFire.origin === "background";
      const agent = runtimeMeta(session.provider).label;
      // The timer's prompt or the finished work, for the turn's source row.
      const detail = (timerFire.prompt ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
        ?.slice(0, 200);
      const body = (timerFire.prompt ?? "").trim().slice(0, 8 * 1024);
      entries.push({
        id: `${id}:timer-fire-boundary`,
        at: event.at,
        kind: "boundary",
        // A turn the agent ran on its own: the person did not start it.
        continuation: background ? "background" : "scheduled",
        ...(detail ? { continuationDetail: detail } : {}),
        ...(body ? { continuationBody: body } : {}),
        ...(timerFire.catchUp ? { continuationCatchUp: true } : {}),
        ...(timerFire.tasks?.length
          ? {
              backgroundTasks: timerFire.tasks.map((task) => ({
                ...task,
                sessionId: session.id,
              })),
            }
          : {}),
        ...(event.metadata?.inputSource
          ? { inputSource: event.metadata.inputSource }
          : {}),
        text: caughtUp
          ? caughtUp
          : when
            ? i18n.t(
                background
                  ? "chat:transcript.backgroundContinuedAt"
                  : "chat:transcript.timerFiredAt",
                { when, agent },
              )
            : i18n.t(
                background
                  ? "chat:transcript.backgroundContinued"
                  : "chat:transcript.timerFired",
                { agent },
              ),
      });
      if (timerFire.response) {
        entries.push({
          id: `${id}:timer-fire-response`,
          at: timerFire.completedAt || event.at,
          kind: event.level === "error" ? "failure" : "assistant",
          text: timerFire.response,
          ...(event.metadata?.turnUsage
            ? { usage: event.metadata.turnUsage }
            : {}),
          ...(event.level !== "error" && event.metadata?.fileReferences?.length
            ? { fileReferences: event.metadata.fileReferences }
            : {}),
        });
      }
      continue;
    }
    const requestUsage = event.metadata?.requestUsage;
    if (requestUsage) {
      applyRequestUsage(entries, usageIndex, response, requestUsage);
      continue;
    }
    flushResponse();
    const turnUsage = event.metadata?.turnUsage;
    const fileReferences = event.metadata?.fileReferences;
    if (turnUsage || fileReferences) {
      // Both belong to the answer this turn ended with, if it gave one.
      const answer = [...entries]
        .reverse()
        .find((entry) => entry.kind === "assistant" || entry.kind === "user");
      if (answer?.kind === "assistant") {
        if (turnUsage) answer.usage = turnUsage;
        if (fileReferences?.length) answer.fileReferences = fileReferences;
      }
      continue;
    }
    // A message another session sent (its input, or steered in) names it.
    const sentBySessionId = event.metadata?.sentBySessionId;
    const steered = event.label === sessionEventLabels.steeredIntoTurn;
    if (event.message) {
      // An annotated message's text (sent, or steered into a running turn)
      // carries the wrapper for the model; the person sees their own text,
      // with the annotations beside it.
      const annotated =
        (event.label === sessionEventLabels.userMessage || steered) &&
        (event.message.annotations?.length ?? 0) > 0;
      const update: TranscriptEntry = {
        ...event.message,
        ...(annotated
          ? { text: stripAnnotationWrapper(event.message.text ?? "") }
          : {}),
        id,
        stepId: `agent-session:${session.id}:${event.id}`,
        at: event.message.at ?? event.at,
        ...(sentBySessionId ? { sentBySessionId } : {}),
        ...(event.metadata?.inputSource
          ? { inputSource: event.metadata.inputSource }
          : {}),
        ...(steered ? { steered } : {}),
        ...(event.label === sessionEventLabels.userMessage &&
        event.metadata?.channelOrigin
          ? { channelOrigin: event.metadata.channelOrigin }
          : {}),
      };
      const previous =
        event.message.kind === "commentary" && event.message.id
          ? commentary.get(id)
          : undefined;
      if (previous) {
        Object.assign(previous, update, { stepId: previous.stepId });
      } else {
        entries.push(update);
        if (event.message.kind === "commentary" && event.message.id)
          commentary.set(id, update);
        if (update.kind === "tool" && update.callId)
          toolSteps.set(update.callId, update);
      }
    } else if (event.detail.trim()) {
      entries.push({
        id,
        at: event.at,
        kind: steered ? "user" : "status",
        title: event.label,
        text: event.detail,
        ...(sentBySessionId ? { sentBySessionId } : {}),
        ...(event.metadata?.inputSource
          ? { inputSource: event.metadata.inputSource }
          : {}),
        ...(steered ? { steered } : {}),
      });
    }
  }
  flushResponse();
  for (const entry of entries)
    if (entry.fileReferences)
      entry.fileReferences = settledFileReferences(
        entry.fileReferences,
        recordedFiles,
        session.id,
      );
  for (const [id, paths] of turnFiles) {
    const answer = lastAnswer.get(id);
    if (answer) answer.turnFiles = { turnId: id, count: paths.size };
  }
  const last = entries.at(-1);
  if (last && isSessionWorking(session)) last.streaming = true;
  return entries;
}

export function subagentTranscriptEntries(
  transcript: AgentSubagentTranscript,
): TranscriptEntry[] {
  const messages = transcript.messages ?? [];
  return messages.map((message, index) => ({
    id: `${transcript.taskId}:${message.id}`,
    text: message.content,
    kind:
      message.kind ??
      (message.role === "user"
        ? "user"
        : message.role === "tool"
          ? "tool"
          : message.title
            ? "reasoning"
            : "assistant"),
    title: message.title,
    callId: message.callId,
    status: message.status,
    requestUsage: message.requestUsage,
    streaming: transcript.status === "running" && index === messages.length - 1,
  }));
}
