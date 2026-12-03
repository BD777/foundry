import { getRuntimeSkillAdapter } from "../../skills/runtime-skills.js";
import type { ManagedSkillRuntime } from "../../skills/skill-materializer.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import {
  parseAgentQuestionReply,
  processLabels,
  sessionEventLabels,
  sessionInputEventId,
  type AgentSession,
  type ChatAttachment,
  type SessionInputAnnotation,
  type TranscriptMessage,
} from "@bd777/foundry-protocol";
import { AcpClient } from "../../harness/agent-runtime/acp-client.js";
import { acquireRuntime } from "../../harness/agent-runtime/maintenance.js";
import {
  antigravityHome,
  antigravityInvocationWithProxy,
  requireAntigravityLogin,
} from "../../harness/native/antigravity.js";
import {
  profileID,
  type AgentProfileLocalConfig,
} from "../../harness/profiles.js";
import { PendingReplies } from "../../platform/pending-replies.js";
import { sessionAmbientEnvironment } from "../session-ambient.js";
import { currentInput, userMessageText } from "../session-prompt.js";
import { SessionTurnFiles } from "../files/session-files.js";
import { executionSessionsRoot } from "../session-artifacts.js";
import {
  AgentSessionCanceledError,
  SessionNotSteerableError,
  registerActiveSessionCancelTarget,
  registerActiveSessionSteerTarget,
} from "../session-control.js";
import type { SessionEventEmitter } from "../session-state.js";
import {
  sessionQuestionsTo,
  claudeQuestionWaitMs,
} from "./claude-questions.js";
import {
  parseElicitationForm,
  questionCardMessage,
} from "./elicitation-questions.js";
import { prepareTurnDirectory } from "./turn-directory.js";
import {
  antigravityTurnUsage,
  parseAntigravityPlannerSteps,
  turnUsageMetadata,
} from "../usage/turn-usage.js";

function mcpServers(session: AgentSession) {
  const ambient = sessionAmbientEnvironment(session.id);
  if (!ambient.FOUNDRY_SESSION_TOKEN) return [];
  return [
    {
      name: "foundry",
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../../foundry-cli.js", import.meta.url)),
        "mcp",
      ],
      env: Object.entries({ ...ambient, FOUNDRY_SESSION_ID: session.id }).map(
        ([name, value]) => ({ name, value }),
      ),
    },
  ];
}

async function buildPromptBlocks(
  input: {
    prompt: string;
    attachments?: ChatAttachment[];
    sentBySessionId?: string;
    annotations?: SessionInputAnnotation[];
    importedContext?: string;
  },
  capabilities: Record<string, boolean> = {},
) {
  const importedContext = input.importedContext?.trim();
  const baseText = userMessageText(
    input.prompt,
    [],
    input.sentBySessionId,
    input.annotations,
  );
  const text = importedContext
    ? [
        `Context imported from the same Foundry chat before this turn:\n\n${importedContext}`,
        baseText,
      ]
        .filter(Boolean)
        .join("\n\n")
    : baseText;
  const blocks: Record<string, string>[] = text ? [{ type: "text", text }] : [];
  for (const attachment of input.attachments ?? []) {
    if (attachment.kind === "image") {
      if (!capabilities.image)
        throw new Error(
          "Antigravity does not accept images on this connection.",
        );
      blocks.push({
        type: "image",
        data: (await readFile(attachment.path)).toString("base64"),
        mimeType: attachment.mimeType,
      });
    } else {
      blocks.push({
        type: "resource_link",
        uri: pathToFileURL(attachment.path).href,
        name: attachment.name,
        mimeType: attachment.mimeType,
      });
    }
  }
  return blocks;
}

async function promptBlocks(
  session: AgentSession,
  capabilities: Record<string, boolean> = {},
) {
  return buildPromptBlocks(currentInput(session), capabilities);
}

// agy can finish a prompt successfully at the RPC layer while reporting a
// provider failure in its last assistant message.
/** agy meters Gemini models and the other vendors' models (Claude, GPT) as
 * separate allowances, so a quota failure names the one the turn used. */
function quotaPool(model: string | undefined): string {
  if (!model) return "";
  return /gemini/i.test(model) ? "Gemini " : "Claude/GPT ";
}

function terminalFailure(
  text: string,
  profile: string,
  model?: string,
):
  | { reason: string; onlyWarning: boolean; retry?: "auth" | "transient" }
  | undefined {
  const end = text.trimEnd();
  const lineStart = end.lastIndexOf("\n") + 1;
  const native = end.slice(lineStart).trim();
  const onlyWarning = !end.slice(0, lineStart).trim();
  const warning = /^⚠\uFE0F?\s*/.test(native);
  if (
    /^(?:⚠\uFE0F?\s*)?User location is not supported\.?$/i.test(native) ||
    (warning && /User location is not supported/i.test(native))
  )
    return { reason: "Antigravity region: " + native, onlyWarning };
  if (!warning) return;
  const status = /\(code (\d+)\)/i.exec(native);
  const network =
    /\b(?:NETWORK[ _]ERROR|FETCH FAILED|ECONNRESET|ETIMEDOUT|UNAVAILABLE|DEADLINE_EXCEEDED)\b/i.test(
      native,
    );
  if (!status && !network) return;
  const code = Number(status?.[1]);
  if (code === 429 || /\bRESOURCE_EXHAUSTED\b/i.test(native)) {
    const reset =
      /\b(?:resets?|available again|try again)\s+(?:in|at|after)\s+[^()\n]+/i.exec(
        native,
      );
    return {
      reason:
        "Antigravity " +
        quotaPool(model) +
        "quota exhausted for profile " +
        profile +
        (model ? ", model " + model : "") +
        (reset ? " (" + reset[0].trim() + ")" : ""),
      onlyWarning,
    };
  }
  const auth = code === 401 || code === 403;
  const transient = (code >= 500 && code < 600) || network;
  return {
    reason:
      "Antigravity " +
      (auth ? "auth" : transient ? "transient" : "API error") +
      ": " +
      native,
    retry: code === 401 ? "auth" : transient ? "transient" : undefined,
    onlyWarning,
  };
}

async function readAntigravityTranscript(
  profileId: string,
  nativeId: string,
): Promise<string> {
  if (!nativeId) return "";
  const transcriptPath = join(
    antigravityHome(profileId),
    ".gemini",
    "antigravity-cli",
    "brain",
    nativeId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  try {
    return await readFile(transcriptPath, "utf8");
  } catch {
    return "";
  }
}

export async function runAntigravityWorkspaceSession(
  cwd: string,
  session: AgentSession,
  profile: AgentProfileLocalConfig,
  emit: SessionEventEmitter,
  emitSetup: () => Promise<void>,
  report: (id: string) => void,
  managedSkills?: ManagedSkillRuntime,
) {
  const input = currentInput(session);
  if (session.forkNativeSessionId)
    throw new Error("This Antigravity CLI does not advertise session forking.");
  if (profile.command || profile.connectionType !== "local_login")
    throw new Error(
      "Antigravity requires an official device subscription profile.",
    );
  const dir = await prepareTurnDirectory(cwd, session);
  const inputId = input.id;
  const turnStartedAt = Date.now();
  const files = SessionTurnFiles.forSession(
    cwd,
    executionSessionsRoot(cwd),
    session,
    emit,
    turnStartedAt,
  );
  const answers = new PendingReplies<string>();
  const cancel = new AbortController();
  let nativeId = session.nativeSessionId ?? "";
  let prompting = false;
  let cancelDeadline: ReturnType<typeof setTimeout> | undefined;
  let steerCancelDeadline: ReturnType<typeof setTimeout> | undefined;
  let response = "";
  const tools = new Map<string, TranscriptMessage>();
  const runningToolIds = new Set<string>();
  let toolIntervalStart: number | undefined;
  let toolMs = 0;
  let promptWaitMs = 0;
  let promptSentAt = turnStartedAt;
  let firstTokenAt: number | undefined;
  let streamKind = "";
  let streamText = "";
  let streamId = "";
  const release = await acquireRuntime("antigravity");
  let client: AcpClient | undefined;
  let stopCancel = () => {};
  let stopSteer = () => {};
  let disposeSkills: (() => void) | undefined;
  const flushToolInterval = (now = Date.now()) => {
    if (toolIntervalStart !== undefined && runningToolIds.size === 0) {
      toolMs += Math.max(0, now - toolIntervalStart);
      toolIntervalStart = undefined;
    }
  };
  try {
    const resolvedProfileId = profileID(profile);
    requireAntigravityLogin(resolvedProfileId);
    const mountedSkills = getRuntimeSkillAdapter(
      "antigravity",
    ).mountWorkspaceSkills(managedSkills, {
      workspacePath: cwd,
      profileId: resolvedProfileId,
      turnDir: dir,
    });
    disposeSkills = mountedSkills.dispose;
    const invocation = await antigravityInvocationWithProxy(resolvedProfileId, {
      geminiDir: mountedSkills.geminiDir,
    });
    const permission =
      session.antigravityPermissionMode ||
      profile.antigravityPermissionMode ||
      "bypassPermissions";
    const bypass = permission === "bypassPermissions";
    if (bypass) invocation.args.push("--dangerously-skip-permissions");
    let hadActivity = false;
    let terminalText = "";
    const connect = () =>
      new AcpClient(invocation, cwd, {
        acceptUpdate: () => prompting,
        async update({ sessionId, update }) {
          if (!prompting || sessionId !== nativeId) return;
          const kind = update.sessionUpdate;
          if (
            kind === "agent_message_chunk" ||
            kind === "agent_thought_chunk"
          ) {
            if (firstTokenAt === undefined) firstTokenAt = Date.now();
            if (update.content?.type !== "text") {
              hadActivity = true;
              return;
            }
            if (
              kind === "agent_thought_chunk" &&
              (response || update.content.text)
            )
              hadActivity = true;
            if (streamKind !== kind) {
              streamKind = kind;
              streamText = "";
              streamId = randomUUID();
            }
            streamText += update.content.text;
            if (kind === "agent_message_chunk") {
              // A native warning may start a separate message with no newline.
              if (
                /^\s*(?:⚠|User location is not supported)/i.test(
                  update.content.text,
                )
              ) {
                if (terminalText.trim()) hadActivity = true;
                terminalText = "";
              }
              terminalText += update.content.text;
              response = streamText;
            }
            await emit(
              sessionEventLabels.responseStream,
              streamText,
              undefined,
              undefined,
              {
                id: streamId,
                text: streamText,
                kind:
                  kind === "agent_message_chunk" ? "assistant" : "reasoning",
              },
            );
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            hadActivity = true;
            streamKind = "";
            const status =
              update.status === "completed" || update.status === "failed"
                ? update.status
                : "running";
            const now = Date.now();
            if (status === "running") {
              if (runningToolIds.size === 0) toolIntervalStart = now;
              runningToolIds.add(update.toolCallId);
            } else {
              runningToolIds.delete(update.toolCallId);
              flushToolInterval(now);
            }
            const previous = tools.get(update.toolCallId);
            const text = update.content
              ?.flatMap((part: { content?: { text?: string } }) =>
                part.content?.text ? [part.content.text] : [],
              )
              .join("\n");
            const message: TranscriptMessage = {
              id: update.toolCallId,
              callId: update.toolCallId,
              kind: "tool",
              status,
              title: update.title ?? previous?.title,
              text: text || previous?.text || update.title || "",
            };
            tools.set(update.toolCallId, message);
            await emit(
              "Antigravity tool",
              message.title ?? "",
              undefined,
              undefined,
              message,
            );
          } else if (kind === "plan") {
            hadActivity = true;
          } else if (kind === "usage_update") {
            await emit("Context usage", "", undefined, {
              contextUsage: {
                inputTokens: update.used,
                contextWindow: update.size,
              },
            });
          }
        },
        async permission({ sessionId, options, toolCall }) {
          const cancelled = { outcome: { outcome: "cancelled" } };
          if (!prompting || cancel.signal.aborted || sessionId !== nativeId)
            return cancelled;
          // Under bypassPermissions, we already pass --dangerously-skip-permissions,
          // but agy may still emit a permission prompt (e.g. outside-workspace
          // paths or policy checks). Auto-select its allow option instead of
          // nagging the person who explicitly chose Bypass permissions.
          if (bypass) {
            const allowOption =
              options.find(
                (item: { kind?: string; name?: string }) =>
                  item.kind === "allow_once" || item.kind === "allow_always",
              ) ??
              options.find((item: { name?: string }) =>
                /^allow\b/i.test(item.name ?? ""),
              );
            if (allowOption) {
              return {
                outcome: {
                  outcome: "selected",
                  optionId: allowOption.optionId,
                },
              };
            }
          }
          if (sessionQuestionsTo(session) !== "person") return cancelled;
          hadActivity = true;
          const id = randomUUID();
          const detail = toolCall.rawInput
            ? JSON.stringify(toolCall.rawInput, null, 2).slice(0, 4000)
            : undefined;
          const message: TranscriptMessage = {
            id,
            kind: "assistant",
            text: toolCall.title,
            questions: [
              {
                title: toolCall.title,
                detail,
                unranked: true,
                options: options.map((item: { name: string }) => item.name),
              },
            ],
          };
          const waitStartedAt = Date.now();
          const wait = answers
            .wait<string[]>(id, {
              signal: cancel.signal,
              timeout: {
                ms: claudeQuestionWaitMs(),
                error: () => new Error("Permission request expired."),
              },
            })
            .catch(() => []);
          try {
            await emit(
              sessionEventLabels.responseStream,
              message.text,
              undefined,
              undefined,
              message,
            );
            const replyAnswers = await wait;
            const answer = replyAnswers[0] ?? "";
            const matches = options.filter(
              (item: { name: string }) => item.name === answer,
            );
            return matches.length === 1
              ? {
                  outcome: {
                    outcome: "selected",
                    optionId: matches[0].optionId,
                  },
                }
              : cancelled;
          } finally {
            promptWaitMs += Math.max(0, Date.now() - waitStartedAt);
            answers.reject(id, new Error("Permission request closed."));
            await emit(sessionEventLabels.questionSettled, id, "info");
          }
        },
        async elicitation(params) {
          const cancelled = { action: "cancel" };
          const sessionId =
            typeof params.sessionId === "string" ? params.sessionId : nativeId;
          if (
            !prompting ||
            cancel.signal.aborted ||
            (sessionId && sessionId !== nativeId) ||
            sessionQuestionsTo(session) !== "person"
          )
            return cancelled;
          const form = parseElicitationForm(params.requestedSchema);
          if (!form) return { action: "decline" };
          hadActivity = true;
          const id =
            typeof params.elicitationId === "string" && params.elicitationId
              ? `elicitation_${params.elicitationId}`
              : `elicitation_${randomUUID()}`;
          const preamble =
            typeof params.message === "string" ? params.message : undefined;
          const message = questionCardMessage(id, form.questions, preamble);
          const waitStartedAt = Date.now();
          const wait = answers
            .wait<string[]>(id, {
              signal: cancel.signal,
              timeout: {
                ms: claudeQuestionWaitMs(),
                error: () => new Error("Question request expired."),
              },
            })
            .catch(() => undefined);
          try {
            await emit(
              sessionEventLabels.responseStream,
              message.text,
              undefined,
              undefined,
              message,
            );
            const replyAnswers = await wait;
            if (!replyAnswers) return cancelled;
            return form.encodeAnswers(replyAnswers);
          } finally {
            promptWaitMs += Math.max(0, Date.now() - waitStartedAt);
            answers.reject(id, new Error("Question request closed."));
            await emit(sessionEventLabels.questionSettled, id, "info");
          }
        },
      });
    let acp = (client = connect());
    let promptCapabilities: Record<string, boolean> = {};
    const pendingSteers: Array<{
      blocks: Record<string, string>[];
      inputId?: string;
    }> = [];
    stopCancel = registerActiveSessionCancelTarget(session.id, {
      provider: session.provider,
      inputId,
      cancel() {
        cancel.abort();
        clearTimeout(steerCancelDeadline);
        if (!prompting) return acp.close();
        acp.notify("session/cancel", { sessionId: nativeId });
        cancelDeadline = setTimeout(() => acp.close(), 1500);
        cancelDeadline.unref();
      },
    });
    stopSteer = registerActiveSessionSteerTarget(session.id, {
      provider: session.provider,
      async steer(text, attachments, steerInputId, sender, options) {
        if (!sender && !attachments?.length) {
          const replies = parseAgentQuestionReply(text) ?? [];
          // Group replies by itemId so multi-question cards settle in one reply.
          const grouped = new Map<string, string[]>();
          for (const reply of replies) {
            const list = grouped.get(reply.itemId) ?? [];
            const idx = Math.max(0, reply.index);
            list[idx] = reply.noAnswer ? "" : reply.answer;
            grouped.set(reply.itemId, list);
          }
          for (const [itemId, replyAnswers] of grouped) {
            const waiting = answers.take(itemId);
            if (!waiting) continue;
            try {
              await emit(
                sessionEventLabels.steeredIntoTurn,
                text,
                "info",
                undefined,
                undefined,
                steerInputId ? sessionInputEventId(steerInputId) : undefined,
              );
            } catch (error) {
              waiting.reject(
                new Error("Could not record the question answer."),
              );
              throw error;
            }
            waiting.resolve(replyAnswers);
            return;
          }
        }
        // Native agent first: agy ACP v1 has no non-destructive mid-turn steer
        // RPC, so only "interrupt" (session/cancel + warm follow-up prompt) is
        // supported; "boundary" is honestly refused.
        if (options?.delivery === "boundary") {
          throw new SessionNotSteerableError(
            "Antigravity does not support at-next-step steering; use interrupt or next turn.",
          );
        }
        if (cancel.signal.aborted || !prompting || !nativeId) {
          throw new SessionNotSteerableError();
        }
        const trimmed = text.trim();
        if (!trimmed && !attachments?.length && !options?.annotations?.length) {
          throw new Error("Steer message is required.");
        }
        const blocks = await buildPromptBlocks(
          {
            prompt: trimmed,
            attachments,
            sentBySessionId: sender,
            annotations: options?.annotations,
          },
          promptCapabilities,
        );
        await emit(
          sessionEventLabels.steeredIntoTurn,
          trimmed,
          "info",
          undefined,
          attachments?.length || options?.annotations?.length
            ? {
                id: `steer_${randomUUID()}`,
                kind: "user",
                text: trimmed,
                ...(attachments?.length ? { attachments } : {}),
                ...(options?.annotations?.length
                  ? { annotations: options.annotations }
                  : {}),
              }
            : undefined,
          steerInputId ? sessionInputEventId(steerInputId) : undefined,
        );
        pendingSteers.push({ blocks, inputId: steerInputId });
        if (prompting && !cancel.signal.aborted) {
          acp.notify("session/cancel", { sessionId: nativeId });
          clearTimeout(steerCancelDeadline);
          steerCancelDeadline = setTimeout(() => {
            if (pendingSteers.length > 0 && !cancel.signal.aborted) {
              acp.close();
            }
          }, 1500);
          steerCancelDeadline.unref();
        }
      },
    });
    await emitSetup();
    const retries = { auth: 0, transient: 0 };
    let prompt: Awaited<ReturnType<typeof promptBlocks>> | undefined;
    let baselineStepIndex = -1;
    let lastAcpResult: Record<string, unknown> = {};
    let acpReady = false;
    let sessionCapabilities: Record<string, unknown> | undefined;
    for (;;) {
      if (!acpReady) {
        const { agentCapabilities } = await acp.initialize({
          elicitation: true,
        });
        promptCapabilities = agentCapabilities.promptCapabilities ?? {};
        sessionCapabilities = agentCapabilities.sessionCapabilities;
        const setup = { cwd, mcpServers: mcpServers(session) };
        const opened = nativeId
          ? await acp.request(
              sessionCapabilities?.resume ? "session/resume" : "session/load",
              { ...setup, sessionId: nativeId },
            )
          : await acp.request("session/new", setup);
        nativeId ||= opened.sessionId;
        if (!nativeId)
          throw new Error("Antigravity returned no native session id.");
        if (!prompt) {
          report(nativeId);
          const existingTranscript = await readAntigravityTranscript(
            resolvedProfileId,
            nativeId,
          );
          const priorSteps = parseAntigravityPlannerSteps(existingTranscript);
          baselineStepIndex = priorSteps.length
            ? priorSteps[priorSteps.length - 1]!.stepIndex
            : -1;
        }
        let options = opened.configOptions ?? [];
        const mode = bypass ? "default" : permission;
        const modeOption = options.find(
          (option: { category?: string; id: string }) =>
            (option.category ?? option.id) === "mode",
        );
        if (
          modeOption
            ? modeOption.currentValue !== mode
            : !bypass && opened.modes?.currentModeId !== mode
        ) {
          if (modeOption) {
            const changed = await acp.request("session/set_config_option", {
              sessionId: nativeId,
              configId: modeOption.id,
              value: mode,
            });
            options = changed.configOptions ?? options;
          } else {
            await acp.request("session/set_mode", {
              sessionId: nativeId,
              modeId: mode,
            });
          }
        }
        for (const [category, value] of [
          ["model", session.model || profile.model],
          [
            "thought_level",
            session.antigravityEffort || profile.antigravityEffort,
          ],
        ]) {
          if (!value) continue;
          const option = options.find(
            (o: { category?: string; id: string }) =>
              (o.category ?? o.id) === category,
          );
          if (
            !option &&
            category === "model" &&
            opened.models?.availableModels?.some(
              (model: { modelId: string }) => model.modelId === value,
            )
          ) {
            if (opened.models.currentModelId !== value)
              await acp.request("session/set_model", {
                sessionId: nativeId,
                modelId: value,
              });
            continue;
          }
          if (!option)
            throw new Error(
              `Antigravity did not advertise a ${category} option.`,
            );
          if (option.currentValue !== value) {
            const changed = await acp.request("session/set_config_option", {
              sessionId: nativeId,
              configId: option.id,
              value,
            });
            options = changed.configOptions ?? options;
          }
        }
        acpReady = true;
      }
      if (!prompt) await files.snapshotWorkTree();
      prompt ??= await promptBlocks(session, promptCapabilities);
      promptSentAt = Date.now();
      firstTokenAt = undefined;
      runningToolIds.clear();
      toolIntervalStart = undefined;
      toolMs = 0;
      promptWaitMs = 0;
      prompting = true;
      let result: Record<string, unknown> | undefined;
      try {
        result = await acp.request("session/prompt", {
          sessionId: nativeId,
          prompt,
        });
      } catch (error) {
        prompting = false;
        clearTimeout(steerCancelDeadline);
        runningToolIds.clear();
        flushToolInterval();
        if (!cancel.signal.aborted && pendingSteers.length > 0) {
          // Fallback close while cancelling for an interrupt steer: reconnect
          // warm via session/resume and immediately run the steered prompt.
          const drained = pendingSteers.splice(0, pendingSteers.length);
          prompt = drained.flatMap((entry) => entry.blocks);
          for (const entry of drained) {
            if (entry.inputId) {
              await emit(
                sessionEventLabels.steerConsumed,
                entry.inputId,
                "info",
              );
            }
          }
          acp.close();
          acp = client = connect();
          acpReady = false;
          streamKind = "";
          response = "";
          terminalText = "";
          hadActivity = false;
          continue;
        }
        throw error;
      }
      prompting = false;
      clearTimeout(steerCancelDeadline);
      runningToolIds.clear();
      flushToolInterval();
      lastAcpResult = result;
      if (cancel.signal.aborted) throw new AgentSessionCanceledError();
      if (pendingSteers.length > 0) {
        const drained = pendingSteers.splice(0, pendingSteers.length);
        prompt = drained.flatMap((entry) => entry.blocks);
        for (const entry of drained) {
          if (entry.inputId) {
            await emit(sessionEventLabels.steerConsumed, entry.inputId, "info");
          }
        }
        streamKind = "";
        response = "";
        terminalText = "";
        hadActivity = false;
        continue;
      }
      if (result.stopReason === "cancelled")
        throw new AgentSessionCanceledError();
      const failure = terminalFailure(
        terminalText,
        profile.label || resolvedProfileId,
        session.model || profile.model,
      );
      if (!failure) break;
      const retry = failure.retry;
      if (
        !retry ||
        !failure.onlyWarning ||
        hadActivity ||
        !sessionCapabilities?.resume ||
        retries[retry] >= (retry === "auth" ? 1 : 2)
      )
        throw new Error(failure.reason);
      retries[retry]++;
      await delay(3500, undefined, { signal: cancel.signal });
      acp.close();
      acp = client = connect();
      acpReady = false;
      streamKind = "";
      response = "";
      terminalText = "";
    }
    const turnEndedAt = Date.now();
    const afterTranscript = await readAntigravityTranscript(
      resolvedProfileId,
      nativeId,
    );
    const transcriptSteps = parseAntigravityPlannerSteps(
      afterTranscript,
      baselineStepIndex,
    );
    const activeTurnMs = Math.max(0, turnEndedAt - promptSentAt);
    const modelMs = Math.max(0, activeTurnMs - toolMs - promptWaitMs);
    const ttftMs =
      firstTokenAt !== undefined
        ? Math.max(0, firstTokenAt - promptSentAt)
        : undefined;
    const { turnUsage, requestUsages } = antigravityTurnUsage({
      acpUsage: lastAcpResult.usage,
      transcriptSteps,
      model: session.model || profile.model,
      modelMs,
      ttftMs,
      timingEstimated: true,
    });
    for (const requestUsage of requestUsages) {
      await emit(
        processLabels.modelRequestUsage,
        requestUsage.requestId,
        undefined,
        { requestUsage },
      );
    }
    const usageMeta = turnUsageMetadata(turnUsage, turnStartedAt, "completed");
    const path = join(dir, "result.md");
    await writeFile(path, response + "\n");
    const fileReferences = await files.finish(response);
    await emit(sessionEventLabels.antigravityTurnEnd, path, undefined, {
      fileReferences,
      ...usageMeta,
    });
    return {
      nativeSessionId: nativeId,
      response,
      ...(usageMeta ? { turnUsage: usageMeta.turnUsage } : {}),
    };
  } catch (error) {
    if (cancel.signal.aborted) throw new AgentSessionCanceledError();
    throw error;
  } finally {
    clearTimeout(cancelDeadline);
    clearTimeout(steerCancelDeadline);
    stopCancel();
    stopSteer();
    cancel.abort();
    client?.close();
    disposeSkills?.();
    release();
  }
}
