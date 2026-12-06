import { legacyFoundrySource } from "../../components/conversation/turn-source";
import {
  personalAgentActions,
  type AgentProfileProjection,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionInputSource,
  type ChatAttachment,
  type DeviceProjection,
  type PersonalAgentAction,
  type PersonalAgentDecision,
  type PersonalAgentPolicy,
  type PersonalAgentPolicyPreset,
  type PersonalAgentProposal,
  type PersonalAgentSettings,
  type PersonalAgentTask,
  sessionEventLabels,
  sessionSources,
} from "@bd777/foundry-protocol";
import {
  agentSessionDisplayEvents,
  shouldDisplayAgentSessionEvent,
} from "../../lib/agent-session-events";
import type { ConversationAnnotation } from "../../components/conversation/annotations";
import {
  receivedAnnotations,
  sentPromptText,
} from "../../components/conversation/received-annotations";
import { runtimeCapabilities } from "../../components/agent-runtime/runtime-registry";
import { deviceAwaitedBy } from "../../lib/device-wait";
import { isSessionLive } from "../../lib/session-status";
import {
  toolHandoffs,
  type TurnHandoff,
  type TurnHandoffToolStep,
} from "../../components/conversation/turn-handoffs";

/** This browser's IANA time zone, "" when it reports none. */
export function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
}

// The assistant's rules as the panel shows them. The server holds the same
// values (apps/server/internal/personalagent/defaults.go) and enforces them;
// these only let the page show presets, caps and the fixed words.

/** The words the channel handles before the model (§4, §8), whole message. */
const channelWords = {
  // i18n-ignore: the fixed words people type, matched whatever the language
  stop: ["停", "停下", "停止", "暂停", "stop", "pause"],
  // i18n-ignore: the fixed words people type, matched whatever the language
  resume: ["继续", "resume"],
  // i18n-ignore: the fixed words people type, matched whatever the language
  accept: ["好", "好的", "可以", "行", "ok", "yes"],
  // i18n-ignore: the fixed words people type, matched whatever the language
  decline: ["不", "不用", "不用了", "算了", "no", "no thanks"],
} as const;

export type ChannelCommand = keyof typeof channelWords;

/**
 * What a message does without the model, if it is one of the fixed words:
 * trimmed, case-folded, trailing punctuation ignored, as the server matches
 * them (personalagent.matchesWord).
 */
export function channelCommand(text: string): ChannelCommand | undefined {
  const word = text
    .toLowerCase()
    .replace(/[\p{P}\s]+$/u, "")
    .trim();
  for (const command of Object.keys(channelWords) as ChannelCommand[])
    if ((channelWords[command] as readonly string[]).includes(word))
      return command;
  return undefined;
}

export const defaultPolicy: PersonalAgentPolicy = {
  create_workspace: "auto",
  register_folder: "ask",
  rename_workspace: "auto",
  add_skill: "auto",
  remove_skill_created: "auto",
  remove_skill: "ask",
  bind_connector: "ask",
  unbind_connector: "ask",
  archive_workspace: "ask",
  restore_workspace: "auto",
  archive_session: "auto",
};

export const policyPresets: PersonalAgentPolicyPreset[] = [
  "cautious",
  "default",
  "hands_off",
];

export function presetPolicy(
  preset: PersonalAgentPolicyPreset,
): PersonalAgentPolicy {
  if (preset === "default") return { ...defaultPolicy };
  const decision: PersonalAgentDecision =
    preset === "cautious" ? "ask" : "auto";
  const policy = Object.fromEntries(
    personalAgentActions.map((action) => [action, decision]),
  ) as PersonalAgentPolicy;
  if (preset === "hands_off") policy.bind_connector = "ask";
  return policy;
}

/** The preset a policy is exactly, if any. */
export function matchingPreset(
  policy: PersonalAgentPolicy,
): PersonalAgentPolicyPreset | undefined {
  return policyPresets.find((preset) => {
    const expected = presetPolicy(preset);
    return personalAgentActions.every(
      (action) =>
        expected[action] === (policy[action] ?? defaultPolicy[action]),
    );
  });
}

const strictness: Record<PersonalAgentDecision, number> = {
  deny: 2,
  ask: 1,
  auto: 0,
};

/** The actions a new policy lets the assistant do with less checking. */
export function loosenedActions(
  before: PersonalAgentPolicy,
  after: PersonalAgentPolicy,
): PersonalAgentAction[] {
  return personalAgentActions.filter(
    (action) =>
      strictness[after[action] ?? defaultPolicy[action] ?? "ask"] <
      strictness[before[action] ?? defaultPolicy[action] ?? "ask"],
  );
}

/** The one limit §9 still sets: how long a task may go unanswered before it is reported as possibly stuck. */
export type LimitKey = "stuckAfterMinutes";

export const extraInstructionsMaxChars = 2000;
export const responsibilityMaxChars = 300;

/**
 * The length the Server checks against ResponsibilityMaxChars: trimmed, in
 * characters (code points, Go runes), not UTF-16 units.
 */
export function responsibilityLength(text: string): number {
  return [...text.trim()].length;
}
export const memoryItemMaxChars = 300;

const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export type SettingsProblem =
  | { kind: "extraInstructions" }
  | { kind: "responsibility" }
  | { kind: "executionModels" }
  | { kind: "time"; field: "dailyDigestTime" | "activeHours" }
  | { kind: "limit"; key: LimitKey; min: number };

/** What keeps a draft from being saved, in the order the panel shows. */
export function settingsProblems(
  settings: PersonalAgentSettings,
): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  const completeExecutionModel = (value?: {
    providerId?: string;
    runtime?: string;
    model?: string;
    workerGroupId?: string;
  }) =>
    Boolean(
      value?.workerGroupId ||
      (value?.providerId &&
        value.model &&
        runtimeCapabilities(value.runtime).supportsAutoDispatch),
    );
  if (
    settings.executionModels &&
    (!completeExecutionModel(settings.executionModels) ||
      (settings.executionModels.alternatives ?? []).some(
        (alternative) => !completeExecutionModel(alternative),
      ))
  )
    problems.push({ kind: "executionModels" });
  if (settings.extraInstructions.length > extraInstructionsMaxChars)
    problems.push({ kind: "extraInstructions" });
  if (responsibilityLength(settings.responsibility) > responsibilityMaxChars)
    problems.push({ kind: "responsibility" });
  if (!clockPattern.test(settings.dailyDigestTime))
    problems.push({ kind: "time", field: "dailyDigestTime" });
  if (
    !clockPattern.test(settings.activeHoursStart) ||
    !clockPattern.test(settings.activeHoursEnd)
  )
    problems.push({ kind: "time", field: "activeHours" });
  const stuckAfterMinutes = settings.limits.stuckAfterMinutes;
  if (!Number.isInteger(stuckAfterMinutes) || stuckAfterMinutes < 1)
    problems.push({ kind: "limit", key: "stuckAfterMinutes", min: 1 });
  return problems;
}

/** The person's own conversation with the assistant, not its helpers. */
export function isAssistantSession(session: AgentSession): boolean {
  if (session.role) return session.role === "personal_agent";
  return (
    !session.parentSessionId &&
    !session.issueId &&
    (session.source === undefined || session.source === sessionSources.chat)
  );
}

/**
 * The conversation's latest sessions, oldest first; `excluded` holds
 * sessions that are not the person's (a message channel's).
 * Orders by immutable creation time (`createdAt`) so a later background event
 * on an older session never reorders it below newer sessions (DEV-357).
 */
export function recentAssistantSessions(
  sessions: AgentSession[],
  limit: number,
  excluded?: ReadonlySet<string>,
): AgentSession[] {
  return sessions
    .filter(
      (session) => isAssistantSession(session) && !excluded?.has(session.id),
    )
    .sort((a, b) => {
      const aTime = Date.parse(
        a.createdAt ?? a.startedAt ?? a.lastActivityAt ?? "",
      );
      const bTime = Date.parse(
        b.createdAt ?? b.startedAt ?? b.lastActivityAt ?? "",
      );
      const diff =
        (Number.isFinite(aTime) ? aTime : 0) -
        (Number.isFinite(bTime) ? bTime : 0);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    })
    .slice(-limit);
}

/** One line of the conversation as the home page shows it. */
export interface AssistantLine {
  id: string;
  role: "person" | "assistant";
  text: string;
  /** Files the message carried; a message may be only its files. */
  attachments?: ChatAttachment[];
  /** Annotations on earlier answers the message carried. */
  annotations?: ConversationAnnotation[];
  at?: string;
  streaming?: boolean;
  /**
   * The first line of a later session: a new part of the conversation
   * began, in this session (its id names the break, DEV-336).
   */
  startsConversation?: string;
  /** Work this turn handed to another session or project (DEV-250). */
  handoffs?: TurnHandoff[];
  /**
   * Who or what started the turn, when it was not the person. The
   * conversation renders such a line as its source row, not the person's
   * bubble (DEV-246): a helper's report, another session's message, or a
   * Foundry notice.
   */
  inputSource?: AgentSessionInputSource;
  /**
   * The turn ended without an answer (stopped, or failed): the home says so
   * where the answer would have been, with a retry (DEV-267).
   */
  ended?: {
    status: "canceled" | "failed";
    /** The session's recorded reason, when it has one. */
    reason?: string;
    /** The input this turn ran, to match its saved message. */
    inputId?: string;
  };
}

/**
 * A session's events with its latest input among them. The input's own
 * event can be missing from what the page holds (it was streamed before the
 * session it belongs to arrived); the input then stands in for it, before
 * the first event after it.
 */
function withInputEvent(session: AgentSession): AgentSessionEvent[] {
  const events = agentSessionDisplayEvents(session);
  const input = session.input;
  if (
    (!input?.prompt?.trim() &&
      !input?.attachments?.length &&
      !input?.annotations?.length) ||
    events.some(
      (event) =>
        event.message?.kind === "user" && event.message.id === input.id,
    )
  )
    return events;
  const at = input.at ?? session.startedAt ?? "";
  const after = events.findIndex(
    (event) => Date.parse(event.at) > Date.parse(at),
  );
  const index = after < 0 ? events.length : after;
  const event: AgentSessionEvent = {
    id: `${session.id}_input_${input.id}`,
    sessionId: session.id,
    at,
    label: sessionEventLabels.userMessage,
    detail: input.prompt,
    level: "info",
    message: {
      id: input.id,
      kind: "user",
      text: input.prompt,
      at,
      attachments: input.attachments,
      annotations: input.annotations,
    },
    metadata:
      input.sentBySessionId || input.inputSource
        ? {
            ...(input.sentBySessionId
              ? { sentBySessionId: input.sentBySessionId }
              : {}),
            ...(input.inputSource ? { inputSource: input.inputSource } : {}),
          }
        : undefined,
  };
  return [...events.slice(0, index), event, ...events.slice(index)];
}

/**
 * What the person and the assistant said, without its steps: the person
 * sees answers, not how they were found. A session's answer events either
 * update one answer (snapshots) or, typed, are separate answers.
 */
export function assistantLines(sessions: AgentSession[]): AssistantLine[] {
  const lines: AssistantLine[] = [];
  sessions.forEach((session, index) => {
    const start = lines.length;
    let answer: AssistantLine | undefined;
    // Whether the latest user message got any answer text: a turn that ended
    // without one says so (DEV-267).
    let answered = false;
    // The turn's handoffs are shown under its answer, outside the steps the
    // home does not show at all (DEV-250).
    let steps: TurnHandoffToolStep[] = [];
    // An answer a later step ended; the turn's handoffs still go under its
    // last answer.
    let closed: AssistantLine | undefined;
    const close = () => {
      if (answer?.text.trim()) {
        lines.push(answer);
        closed = answer;
      }
      answer = undefined;
    };
    const flush = () => {
      const last = answer?.text.trim() ? answer : (closed ?? answer);
      if (last) {
        const handoffs = toolHandoffs(steps, session.id);
        if (handoffs.length) last.handoffs = handoffs;
      }
      close();
      closed = undefined;
      steps = [];
    };
    for (const event of withInputEvent(session)) {
      // A step the chat shows ends the answer before it, as in the chat
      // (sessionTranscriptEntries): the turn's next response stream is
      // another answer, not a later snapshot of this one.
      if (answer && separatesAnswers(event)) close();
      if (event.message?.kind === "tool" && event.message.text)
        steps.push({
          id: event.message.id,
          callId: event.message.callId,
          status: event.message.status,
          text: event.message.text,
          title: event.message.title,
        });
      if (event.label === sessionEventLabels.userMessage) {
        flush();
        answered = false;
        const annotations =
          event.message?.annotations ??
          (event.message?.id === session.input?.id
            ? session.input?.annotations
            : undefined);
        const text = sentPromptText(
          event.message?.text ?? event.detail,
          annotations,
        );
        const attachments =
          event.message?.attachments ??
          (event.message?.id === session.input?.id
            ? session.input?.attachments
            : undefined);
        const inputSource =
          legacyFoundrySource(
            text.trimStart(),
            event.metadata?.inputSource,
            event.metadata?.sentBySessionId,
          ) ?? event.metadata?.inputSource;
        // Another session's input with no structured source cannot be named,
        // and must not read as the person's. A Foundry notice is kept: its
        // source row says what started the turn, and its marker or
        // inputSource keeps it out of the person's bubble (DEV-246).
        const unattributable =
          Boolean(event.metadata?.sentBySessionId) && !inputSource;
        if (
          (text.trim() || attachments?.length || annotations?.length) &&
          !unattributable
        )
          lines.push({
            id: `${session.id}:${event.message?.id ?? event.id}`,
            role: "person",
            text,
            ...(attachments?.length ? { attachments } : {}),
            ...(annotations?.length
              ? { annotations: receivedAnnotations(annotations) }
              : {}),
            at: event.message?.at ?? event.at,
            ...(inputSource ? { inputSource } : {}),
          });
        continue;
      }
      const isAnswer = event.message
        ? event.message.kind === "assistant"
        : event.label === sessionEventLabels.responseStream;
      if (!isAnswer) continue;
      const id = `${session.id}:${event.message?.id ?? event.id}`;
      if (event.message && answer && answer.id !== id) flush();
      answer = {
        id: answer && !event.message ? answer.id : id,
        role: "assistant",
        text: event.message?.text ?? event.detail,
        at: answer?.at ?? event.message?.at ?? event.at,
      };
      if ((answer.text ?? "").trim() !== "") answered = true;
    }
    if (answer && isSessionLive(session)) answer.streaming = true;
    flush();
    if (
      !answered &&
      (session.status === "canceled" || session.status === "failed")
    )
      lines.push({
        id: `${session.id}:ended:${session.input?.id ?? ""}`,
        role: "assistant",
        text: "",
        at: session.completedAt,
        ended: {
          status: session.status,
          ...(session.error?.trim() ? { reason: session.error.trim() } : {}),
          ...(session.input?.id ? { inputId: session.input.id } : {}),
        },
      });
    if (index > 0 && lines.length > start)
      lines[start] = { ...lines[start]!, startsConversation: session.id };
  });
  return lines;
}

/**
 * An event the chat shows as a step of its own between two answers; usage,
 * file and frame records belong to steps and show nowhere by themselves.
 */
function separatesAnswers(event: AgentSessionEvent): boolean {
  if (event.label === sessionEventLabels.userMessage) return false;
  const isAnswer = event.message
    ? event.message.kind === "assistant"
    : event.label === sessionEventLabels.responseStream;
  if (isAnswer) return false;
  const metadata = event.metadata;
  if (
    metadata?.requestUsage ||
    metadata?.sessionFile ||
    metadata?.toolFrame ||
    (metadata?.contextUsage && !metadata.contextUsage.compaction)
  )
    return false;
  return Boolean(event.message) || shouldDisplayAgentSessionEvent(event);
}

/**
 * The lines the assistant home shows, without the retired upkeep notices
 * (DEV-252 stopped sending them) and the answer each one forced. The rule
 * reads the input's structured noticeKind (DEV-260) and nothing else; the
 * events stay. A hidden line that opened a conversation hands that mark on.
 */
export function withoutRetiredUpkeepTurns<T extends AssistantLine>(
  lines: T[],
): T[] {
  const shown: T[] = [];
  let hiding = false;
  let startsConversation: string | undefined;
  for (const line of lines) {
    if (line.role === "person") hiding = isRetiredUpkeepInput(line.inputSource);
    if (hiding) {
      startsConversation ??= line.startsConversation;
      continue;
    }
    shown.push(
      startsConversation && !line.startsConversation
        ? { ...line, startsConversation }
        : line,
    );
    startsConversation = undefined;
  }
  return shown;
}

function isRetiredUpkeepInput(source: AgentSessionInputSource | undefined) {
  return source?.kind === "foundry_notice" && source.noticeKind === "upkeep";
}

/** The latest session is answering now. */
export function assistantWorking(sessions: AgentSession[]): boolean {
  const latest = sessions[sessions.length - 1];
  return Boolean(latest && isSessionLive(latest));
}

/**
 * What the conversation shows after its last line: that the assistant waits
 * for its offline computer (never as working), that it is working on an
 * answer not yet streaming, or nothing.
 */
export function assistantActivity(
  latest: AgentSession | undefined,
  devices: readonly DeviceProjection[],
  lastLineStreaming: boolean,
): { waitingFor: DeviceProjection } | "working" | undefined {
  const awaited = deviceAwaitedBy(latest, devices);
  if (awaited) return { waitingFor: awaited };
  return latest && isSessionLive(latest) && !lastLineStreaming
    ? "working"
    : undefined;
}

/**
 * Proposals placed in the conversation: each after the last line said
 * before it was made. Decided ones stay where they were, without buttons.
 */
/**
 * The proposals the home conversation shows. A connector write outside a
 * session's grant is decided in Needs you alone (DEV-267): it is not one of
 * the cards the assistant's conversation carries, and a bare yes or no here
 * must not answer it.
 */
export function conversationProposals(
  proposals: PersonalAgentProposal[],
): PersonalAgentProposal[] {
  return proposals.filter((proposal) => proposal.kind !== "connector_write");
}

export function placeProposals<T extends { at?: string }>(
  lines: T[],
  proposals: PersonalAgentProposal[],
): Array<{ line: T } | { proposal: PersonalAgentProposal }> {
  const ordered = [...proposals].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  const placed: Array<{ line: T } | { proposal: PersonalAgentProposal }> = [];
  let next = 0;
  for (const line of lines) {
    const at = Date.parse(line.at ?? "");
    while (
      next < ordered.length &&
      Number.isFinite(at) &&
      Date.parse(ordered[next]!.createdAt) < at
    )
      placed.push({ proposal: ordered[next++]! });
    placed.push({ line });
  }
  while (next < ordered.length) placed.push({ proposal: ordered[next++]! });
  return placed;
}

/**
 * Whether the page answers a message itself, without the model (§4, §8):
 * the stop switch, resuming a stopped assistant, a bare yes or no while a
 * card waits. Such a message acts at once, even while a reply is being
 * written; queued behind that reply, a stop would wait for the model.
 */
export function answeredWithoutModel(
  text: string,
  stopped: boolean,
  proposals: PersonalAgentProposal[],
): boolean {
  const command = channelCommand(text);
  if (command === "stop") return true;
  if (command === "resume") return stopped;
  if (command === "accept" || command === "decline")
    return answerableProposal(proposals) !== undefined;
  return false;
}

/** The proposal a bare "yes" or "no" answers: the newest still waiting. */
export function answerableProposal(
  proposals: PersonalAgentProposal[],
): PersonalAgentProposal | undefined {
  return proposals
    .filter((proposal) => proposal.status === "pending")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
}

const activeTaskStatuses = new Set<PersonalAgentTask["status"]>([
  "queued",
  "running",
  "asking",
]);

export function isTaskActive(task: PersonalAgentTask): boolean {
  return activeTaskStatuses.has(task.status);
}

const dayMs = 24 * 60 * 60 * 1000;

/**
 * "What it's doing": work under way first (newest first), then what ended
 * in the last day.
 */
export function visibleTasks(
  tasks: PersonalAgentTask[],
  now = Date.now(),
): { active: PersonalAgentTask[]; ended: PersonalAgentTask[] } {
  const newest = (a: PersonalAgentTask, b: PersonalAgentTask) =>
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  return {
    active: tasks.filter(isTaskActive).sort(newest),
    ended: tasks
      .filter(
        (task) =>
          !isTaskActive(task) &&
          now - Date.parse(task.endedAt ?? task.updatedAt) < dayMs,
      )
      .sort(newest),
  };
}

/** A conversation quiet this long starts a new session with the next message (§7). */
export const conversationQuietMs = 2 * 60 * 60 * 1000;

/**
 * The session the next message continues: the latest one, unless the
 * conversation went quiet or that session ended badly; then a new one.
 */
export function continuedSession(
  sessions: AgentSession[],
  now = Date.now(),
): AgentSession | undefined {
  const latest = sessions[sessions.length - 1];
  if (!latest || latest.status === "failed" || latest.status === "canceled")
    return undefined;
  const last = Date.parse(
    latest.lastActivityAt ?? latest.completedAt ?? latest.startedAt ?? "",
  );
  return Number.isFinite(last) && now - last > conversationQuietMs
    ? undefined
    : latest;
}

/** What a new conversation runs on: the chosen choice on the home computer. */
export function assistantRuntime(
  profiles: AgentProfileProjection[],
  homeDeviceId: string,
  settings: Pick<
    PersonalAgentSettings,
    "assistantProfileId" | "assistantModel"
  >,
):
  | {
      provider: AgentProfileProjection["runtime"];
      profileId: string;
      model?: string;
    }
  | undefined {
  const onHome = profiles.filter(
    (profile) =>
      runtimeCapabilities(profile.runtime).supportsAutoDispatch &&
      profile.deviceId === homeDeviceId,
  );
  const chosen =
    onHome.find((profile) => profile.id === settings.assistantProfileId) ??
    onHome.find((profile) => profile.status === "healthy") ??
    onHome[0];
  if (!chosen) return undefined;
  return {
    provider: chosen.runtime,
    profileId: chosen.id,
    ...(settings.assistantModel && chosen.id === settings.assistantProfileId
      ? { model: settings.assistantModel }
      : {}),
  };
}

/** One part of the narrow home's summary line, by its copy key. */
export interface SideSummaryPart {
  key: "home.summary.needsYou" | "home.summary.list" | "home.summary.tasks";
  count: number;
}

/**
 * The narrow home's one-line summary of the side card: only the sections
 * that hold something, in the card's order.
 */
export function sideSummary(counts: {
  needsYou: number;
  list: number;
  tasks: number;
}): SideSummaryPart[] {
  const parts: SideSummaryPart[] = [
    { key: "home.summary.needsYou", count: counts.needsYou },
    { key: "home.summary.list", count: counts.list },
    { key: "home.summary.tasks", count: counts.tasks },
  ];
  return parts.filter((part) => part.count > 0);
}

/**
 * The i18n key of why a saved message waits, by the waiting reason the
 * inbox records for it (the home's receipt line; the Needs you page reads
 * the same reasons through pendingInboxReason).
 */
export function waitingReasonKey(reason: string | undefined) {
  return reason === "device_offline"
    ? "inbox.deviceOffline"
    : reason === "worker_update_needed"
      ? "inbox.workerUpdateRequired"
      : reason === "account_unavailable"
        ? "inbox.accountUnavailable"
        : reason === "assistant_paused"
          ? "inbox.paused"
          : "inbox.pending";
}
