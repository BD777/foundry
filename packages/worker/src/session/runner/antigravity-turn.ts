import { questionRecommendation } from "./question-recommendation.js";
import { dispatchTiming } from "../dispatch-timing.js";
import { getRuntimeSkillAdapter } from "../../skills/runtime-skills.js";
import type { ManagedSkillRuntime } from "../../skills/skill-materializer.js";
import { access, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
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
  type TurnChoices,
} from "@bd777/foundry-protocol";
import { AcpClient } from "../../harness/agent-runtime/acp-client.js";
import { acquireRuntime } from "../../harness/agent-runtime/maintenance.js";
import {
  antigravityHome,
  antigravityInvocationWithProxy,
  requireAntigravityLogin,
} from "../../harness/native/antigravity.js";
import { nativeCli } from "../../harness/native/native-cli.js";
import { antigravitySubagentWork } from "../../native-work/antigravity.js";
import { registerNativeWorkController } from "../../native-work/types.js";
import { recordNativeWork } from "../../session-work/supervisor.js";
import {
  profileID,
  type AgentProfileLocalConfig,
} from "../../harness/profiles.js";
import { PendingReplies } from "../../platform/pending-replies.js";
import { writePrivateJSONAtomicAsync } from "../../platform/storage.js";
import { serverMcpURL } from "../../platform/server-link/server-mcp-forwarder.js";
import {
  sessionAmbientEnvironment,
  sessionEnvironment,
  withoutSessionToken,
} from "../session-ambient.js";
import { currentInput, userMessageText } from "../session-prompt.js";
import { foundryConversation } from "../chat/native-session.js";
import { SessionTurnFiles } from "../files/session-files.js";
import { executionSessionsRoot } from "../session-artifacts.js";
import {
  AgentSessionCanceledError,
  ControlOutcomeUnknownError,
  SessionNotSteerableError,
  registerActiveSessionCancelTarget,
  registerActiveSessionSteerTarget,
  takingChoices,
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
import {
  discoverAntigravitySubagentsInParentTranscript,
  inspectAntigravitySubagentState,
  lookupInvokeSubagentInParentTranscript,
  markAntigravitySubagentEnded,
  markAntigravitySubagentRunning,
  parseInvokeSubagentInput,
  parseInvokeSubagentResult,
  readAntigravitySubagentManifest,
  upsertAntigravitySubagentRecord,
  type AntigravitySubagentRecord,
} from "../tasks/antigravity-subagents.js";

function isInvokeSubagentTool(title: string | undefined): boolean {
  return Boolean(title && /\binvoke_subagent\b/i.test(title));
}

interface AcpToolContent {
  type?: string;
  content?: { text?: string };
  text?: string;
  path?: string;
  oldText?: string | null;
  newText?: string;
}

/** The largest edit whose texts a tool message carries, as JSON. */
const acpDiffLimit = 24_000;

/**
 * An ACP diff (a file's text before and after) in the recorded-input shape
 * the chat reads other runtimes' edits from: the replaced lines, or a new
 * file's content. Lines both ends share are left out, so an edit in a large
 * file stays small; one that is still too large names only its file.
 */
export function acpDiffText(part: AcpToolContent): string | undefined {
  if (part.type !== "diff" || typeof part.newText !== "string") return;
  const file_path = part.path ?? "";
  const fenced = (input: Record<string, string>) =>
    `${file_path}\n\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;
  let input: Record<string, string>;
  if (typeof part.oldText === "string") {
    const before = part.oldText.split("\n");
    const after = part.newText.split("\n");
    let start = 0;
    while (
      start < before.length &&
      start < after.length &&
      before[start] === after[start]
    )
      start++;
    let end = 0;
    while (
      end < before.length - start &&
      end < after.length - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]
    )
      end++;
    input = {
      file_path,
      old_string: before.slice(start, before.length - end).join("\n"),
      new_string: after.slice(start, after.length - end).join("\n"),
    };
  } else {
    input = { file_path, content: part.newText };
  }
  const text = fenced(input);
  return text.length > acpDiffLimit ? file_path : text;
}

function extractAcpToolText(update: {
  content?: AcpToolContent[];
  rawOutput?: unknown;
}): { displayText: string; resultText: string } {
  const displayText =
    update.content
      ?.flatMap((part) => {
        const text = acpDiffText(part) ?? part.content?.text ?? part.text;
        return text ? [text] : [];
      })
      .join("\n") ?? "";
  let rawOutputText = "";
  if (typeof update.rawOutput === "string") {
    rawOutputText = update.rawOutput;
  } else if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      rawOutputText = JSON.stringify(update.rawOutput);
    } catch {
      rawOutputText = "";
    }
  }
  return {
    displayText,
    resultText: [displayText, rawOutputText].filter(Boolean).join("\n"),
  };
}

const foundryMcpReadinessSeconds = 60;

/** The native config is on disk. Give only the bridge a one-use way to get
 * the bearer token from the Worker, and close it before starting the prompt. */
async function serveFoundryMcpToken(token: string) {
  const path = `/${randomUUID()}`;
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== path || !token) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { Connection: "close" }).end(token);
    token = "";
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Foundry MCP token listener has no loopback address.");
  return {
    url: `http://127.0.0.1:${address.port}${path}`,
    close() {
      token = "";
      server.close();
      server.closeAllConnections();
    },
  };
}

async function configureFoundryMcp(
  session: AgentSession,
  geminiDir: string,
  profileGeminiDir: string,
  tokenURL: string,
  readyFile: string,
) {
  const { FOUNDRY_SERVER_URL, FOUNDRY_WORKSPACE_ID } =
    sessionAmbientEnvironment(session.id);
  const configPath = join("config", "mcp_config.json");
  let config: { mcpServers?: Record<string, unknown> } = {};
  try {
    config =
      JSON.parse(await readFile(join(profileGeminiDir, configPath), "utf8")) ??
      {};
  } catch {
    // agy also treats absent or invalid user MCP configuration as empty.
  }
  const serverURL = FOUNDRY_SERVER_URL
    ? new URL(serverMcpURL(new URL("/api/mcp", FOUNDRY_SERVER_URL).href)).origin
    : undefined;
  // agy 1.5.25 imposes a separate 10 s preload deadline on ACP mcpServers.
  // Native config avoids that deadline and preserves agy's default tool-call timeout.
  const mcpServers = {
    ...config.mcpServers,
    foundry: {
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../../foundry-cli.js", import.meta.url)),
        "mcp",
      ],
      env: {
        FOUNDRY_SERVER_URL: serverURL,
        FOUNDRY_WORKSPACE_ID,
        FOUNDRY_SESSION_ID: session.id,
        FOUNDRY_MCP_SESSION_TOKEN_URL: tokenURL,
        FOUNDRY_MCP_READY_FILE: readyFile,
      },
    },
  };
  await writePrivateJSONAtomicAsync(join(geminiDir, configPath), {
    ...config,
    mcpServers,
  });
  return Object.keys(mcpServers);
}

async function waitForFoundryMcp(
  readyFile: string,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  for (;;) {
    signal.throwIfAborted();
    if (
      await access(readyFile).then(
        () => true,
        () => false,
      )
    )
      return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(100, remaining), undefined, { signal });
  }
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

type PromptBlocks = Awaited<ReturnType<typeof buildPromptBlocks>>;

async function promptBlocks(
  session: AgentSession,
  capabilities: Record<string, boolean> = {},
) {
  return buildPromptBlocks(currentInput(session), capabilities);
}

/** agy meters Gemini models and the other vendors' models (Claude, GPT) as
 * separate allowances, so a quota failure names the one the turn used. */
function quotaPool(model: string | undefined): string {
  if (!model) return "";
  return /gemini/i.test(model) ? "Gemini " : "Claude/GPT ";
}

/** ACP tool kinds that only observe, so repeating a turn that ran them is
 * safe after a provider failure. */
const readOnlyToolKinds = new Set(["read", "search", "think"]);

function rawInputField(input: Record<string, unknown>, names: string[]) {
  for (const name of names) if (input[name] !== undefined) return input[name];
}

/** Whether a tool call is a Foundry MCP call to a tool annotated read-only
 * (`readOnlyTools`, from the bridge's catalog). agy reports an MCP call as
 * `MCP Tool <name>` with `call_mcp_tool` arguments (server, tool, arguments);
 * without a server name the call is Foundry's only when Foundry is the one
 * MCP server configured for the turn. `foundry_tools` only searches, or calls
 * the tool it names. */
function readOnlyFoundryMcpCall(
  title: string | undefined,
  rawInput: unknown,
  readOnlyTools: ReadonlySet<string>,
  mcpServers: readonly string[],
): boolean {
  const input =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const titled = /^MCP Tool (\S+)$/.exec(title?.trim() ?? "")?.[1];
  const tool = rawInputField(input, ["ToolName", "toolName", "tool_name"]);
  const name = typeof tool === "string" ? tool : titled;
  if (!name) return false;
  const server = rawInputField(input, [
    "ServerName",
    "serverName",
    "server_name",
  ]);
  if (
    typeof server === "string"
      ? server !== "foundry"
      : mcpServers.length !== 1 || mcpServers[0] !== "foundry"
  )
    return false;
  if (name !== "foundry_tools") return readOnlyTools.has(name);
  let args =
    rawInputField(input, ["Arguments", "arguments", "args"]) ??
    (typeof tool === "string" ? undefined : input);
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return false;
    }
  }
  if (!args || typeof args !== "object") return false;
  const meta = args as { op?: unknown; name?: unknown };
  return (
    meta.op === "search" ||
    (meta.op === "call" &&
      typeof meta.name === "string" &&
      readOnlyTools.has(meta.name))
  );
}

type RetryClass = "auth" | "transient" | "invalidArgument";

const retryLimits: Record<RetryClass, number> = {
  auth: 1,
  transient: 2,
  invalidArgument: 1,
};

/**
 * The failure a prompt ended with. agy answers such a prompt `end_turn` and
 * says what happened in a last message of its own, "⚠ <reason>".
 *
 * `author` is who wrote that message (terminalMessageAuthor): the model may
 * end an answer with a ⚠ line too, and that is no failure. agy's own line is
 * one whatever it says. Unknown (an agy that names no message), only a line
 * with a status code or a network error counts.
 *
 * `streamedOutput`: the model had already streamed text or tool calls in
 * this attempt before the warning arrived.
 */
function terminalFailure(
  text: string,
  profile: string,
  model?: string,
  streamedOutput = false,
  author?: "agy" | "model",
): { reason: string; retry?: RetryClass } | undefined {
  if (author === "model") return;
  const end = text.trimEnd();
  const lineStart = end.lastIndexOf("\n") + 1;
  const native = end.slice(lineStart).trim();
  streamedOutput ||= end.slice(0, lineStart).trim() !== "";
  const warning = /^⚠\uFE0F?\s*/.test(native);
  if (
    /^(?:⚠\uFE0F?\s*)?User location is not supported\.?$/i.test(native) ||
    (warning && /User location is not supported/i.test(native))
  )
    return { reason: "Antigravity region: " + native };
  if (!warning) return;
  const status = /\(code (\d+)\)/i.exec(native);
  const ownLine = author === "agy";
  const network =
    /\b(?:NETWORK[ _]ERROR|FETCH FAILED|ECONNRESET|ETIMEDOUT|UNAVAILABLE|DEADLINE_EXCEEDED)\b/i.test(
      native,
    ) ||
    // agy 1.6 words these as sentences: "There was a network issue connecting
    // to the server", "The request timed out waiting for a response".
    (ownLine && /\bnetwork issue\b|\btimed out\b/i.test(native));
  if (!status && !network && !ownLine) return;
  const code = Number(status?.[1]);
  if (
    code === 429 ||
    /\bRESOURCE_EXHAUSTED\b/i.test(native) ||
    (ownLine && !status && /\bquota\b|exhausted your capacity/i.test(native))
  ) {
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
    };
  }
  const auth = code === 401 || code === 403;
  // Google's Code Assist backend intermittently answers a follow-up model
  // request with NOT_FOUND (404) for a model and account it served seconds
  // earlier (2 of 167 gemini-4-neon requests on 2026-12-09).
  const transient =
    (code >= 500 && code < 600) ||
    code === 404 ||
    /\bNOT_FOUND\b/.test(native) ||
    network;
  // The Code Assist backend has also ended a stream it had been serving for
  // thousands of tokens with INVALID_ARGUMENT (400) (gemini-4-neon,
  // 2026-12-15). The request had been accepted, so that one is retried once;
  // a 400 before any output stays a failure.
  const rejectedMidStream =
    streamedOutput && code === 400 && /\bINVALID_ARGUMENT\b/.test(native);
  return {
    reason:
      "Antigravity " +
      (auth
        ? "auth"
        : transient
          ? "transient service error"
          : status
            ? "API error"
            : "error") +
      ": " +
      native,
    retry:
      code === 401
        ? "auth"
        : transient
          ? "transient"
          : rejectedMidStream
            ? "invalidArgument"
            : undefined,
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

/** How often agy's transcript is read again for a step it does not list. */
const authorAttempts = 6;

/**
 * Who wrote the message `step-<n>`. agy numbers a conversation's messages by
 * the step that produced them, and its transcript lists that step as a
 * PLANNER_RESPONSE when a model answered. A failure's own message has no such
 * step (checked with agy 1.6.5: refused, hanging and mid-answer failures).
 * undefined when agy names no step or its transcript cannot be read.
 */
async function terminalMessageAuthor(
  messageId: string | undefined,
  readTranscript: () => Promise<string>,
): Promise<"agy" | "model" | undefined> {
  const step = Number(/^step-(\d+)$/.exec(messageId ?? "")?.[1] ?? NaN);
  if (!Number.isInteger(step)) return;
  for (let attempt = 0; ; attempt++) {
    const transcript = await readTranscript();
    if (!transcript) return;
    let last = -1;
    for (const line of transcript.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as {
          step_index?: number;
          type?: string;
        };
        if (typeof entry.step_index !== "number") continue;
        last = Math.max(last, entry.step_index);
        if (entry.step_index === step && entry.type === "PLANNER_RESPONSE")
          return "model";
      } catch {
        // A line still being written.
      }
    }
    // The model's own step may reach the file a moment after its message: a
    // good answer read too early must not become a failed turn.
    if (last > step || attempt >= authorAttempts) return "agy";
    await delay(300);
  }
}

/** What agy answers a prompt it cannot add to the turn now: one that waits
 * for the person. The running prompt goes on. */
const promptNotAdded =
  /waiting for a permission or question answer|can't add this prompt/i;

/** How long agy may take to answer whether it took a steered prompt; it does
 * within a second. */
const steerAcceptMs = 15_000;

function addAcpUsage(total: unknown, next: unknown): unknown {
  if (!total || typeof total !== "object") return next;
  if (!next || typeof next !== "object") return total;
  const sum: Record<string, unknown> = { ...total };
  for (const [key, value] of Object.entries(next))
    sum[key] =
      typeof value === "number" && typeof sum[key] === "number"
        ? (sum[key] as number) + value
        : value;
  return sum;
}

/** What a turn runs with: the session's choice, else its profile's. */
function antigravityRunChoices(
  session: TurnChoices,
  profile: AgentProfileLocalConfig,
) {
  return {
    model: session.model || profile.model || "",
    effort: session.antigravityEffort || profile.antigravityEffort || "",
    "permission mode":
      session.antigravityPermissionMode ||
      profile.antigravityPermissionMode ||
      "bypassPermissions",
  };
}

/**
 * The choices a message brings that the running turn does not have. agy sets
 * them as the native session opens, so they wait for the next turn. Naming
 * what the turn already runs with is no change.
 */
export function antigravityWaitingChoices(
  session: TurnChoices,
  profile: AgentProfileLocalConfig,
  choices: TurnChoices,
): string[] {
  const from = antigravityRunChoices(session, profile);
  const chosen = Object.fromEntries(
    Object.entries(choices).filter(([, value]) => value),
  );
  const to = antigravityRunChoices({ ...session, ...chosen }, profile);
  return (Object.keys(from) as (keyof typeof from)[])
    .filter((label) => from[label] !== to[label])
    .map(
      (label) =>
        `${label} ${from[label] || "default"} → ${to[label] || "default"}`,
    );
}

export async function runAntigravityWorkspaceSession(
  cwd: string,
  session: AgentSession,
  profile: AgentProfileLocalConfig,
  emit: SessionEventEmitter,
  emitSetup: () => Promise<void>,
  report: (id: string) => void,
  managedSkills?: ManagedSkillRuntime,
  mcpReadinessSeconds = foundryMcpReadinessSeconds,
) {
  const input = currentInput(session);
  const trace = dispatchTiming();
  if (profile.command || profile.connectionType !== "local_login")
    throw new Error(
      "Antigravity requires an official device subscription profile.",
    );
  const dir = await prepareTurnDirectory(cwd, session);
  const sessionsRoot = executionSessionsRoot(cwd);
  const inputId = input.id;
  const turnStartedAt = Date.now();
  const files = SessionTurnFiles.forSession(
    cwd,
    sessionsRoot,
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
  let subagentPollTimer: ReturnType<typeof setInterval> | undefined;
  let subagentRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let subagentPollInFlight = false;
  let subagentSyncChain = Promise.resolve();
  let response = "";
  const tools = new Map<string, TranscriptMessage>();
  const toolRawInputs = new Map<string, unknown>();
  const baselineSubagentIds = new Set<string>();
  const invokeSubagentCalls: Array<{
    callId: string;
    rawInput?: unknown;
    title?: string;
    matchedTaskId?: string;
  }> = [];
  const turnSubagents = new Map<string, AntigravitySubagentRecord>();
  const settledSubagents = new Map<string, "completed" | "failed">();
  let lastSubagentHeartbeatAt = 0;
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
  let unregisterWork: (() => void) | undefined;
  let disposeSkills: (() => void) | undefined;
  let mcpTokenSource:
    Awaited<ReturnType<typeof serveFoundryMcpToken>> | undefined;
  const flushToolInterval = (now = Date.now()) => {
    if (toolIntervalStart !== undefined && runningToolIds.size === 0) {
      toolMs += Math.max(0, now - toolIntervalStart);
      toolIntervalStart = undefined;
    }
  };
  try {
    const resolvedProfileId = profileID(profile);
    requireAntigravityLogin(resolvedProfileId);
    const antigravityVersion = nativeCli("antigravity").version || "unknown";
    const sandboxed = Boolean(process.argv[1]?.includes("host-child"));
    unregisterWork = registerNativeWorkController(session.id, {
      inspect(taskId) {
        const settled = settledSubagents.get(taskId);
        if (settled) return settled;
        if (turnSubagents.has(taskId)) return "running";
        return "unknown";
      },
      canStop() {
        return false;
      },
      async stop() {
        throw new Error(
          "Antigravity native subagents cannot be stopped individually",
        );
      },
    });
    const brainDir = join(
      antigravityHome(resolvedProfileId),
      ".gemini",
      "antigravity-cli",
      "brain",
    );
    const settleSubagent = async (
      entry: AntigravitySubagentRecord,
      outcome: "completed" | "failed",
      summary?: string,
      usage?: AntigravitySubagentRecord["usage"],
    ) => {
      if (settledSubagents.has(entry.taskId)) return;
      settledSubagents.set(entry.taskId, outcome);
      markAntigravitySubagentEnded(entry.taskId);
      const endedAt = new Date().toISOString();
      upsertAntigravitySubagentRecord(sessionsRoot, session.id, {
        ...entry,
        status: outcome,
        ...(summary ? { summary } : {}),
        ...(usage ? { usage } : {}),
      });
      recordNativeWork(
        session.id,
        antigravitySubagentWork(
          {
            taskId: entry.taskId,
            title: entry.title,
            startedAt: entry.startedAt,
            status: outcome,
            endedAt,
          },
          {
            sessionId: nativeId || session.nativeSessionId || "",
            version: antigravityVersion,
          },
        ),
      );
      await emit(
        outcome === "completed"
          ? processLabels.subtaskCompleted
          : processLabels.subtaskFailed,
        summary || entry.title || "Subtask finished.",
        outcome === "completed" ? "info" : "error",
        {
          taskId: entry.taskId,
          taskType: "local_agent",
          toolUseId: entry.toolUseId,
          taskStatus: outcome === "completed" ? "completed" : "stopped",
          ...(usage ? { subagentUsage: usage } : {}),
        },
      );
    };
    const registerTurnSubagent = async (params: {
      conversationId: string;
      toolUseId: string;
      role?: string;
      subagentType?: string;
      prompt?: string;
      fallbackTitle?: string;
      startedAt?: string;
    }) => {
      if (
        !params.conversationId ||
        baselineSubagentIds.has(params.conversationId) ||
        turnSubagents.has(params.conversationId)
      ) {
        return;
      }
      const nowIso = new Date().toISOString();
      const entry: AntigravitySubagentRecord = {
        taskId: params.conversationId,
        toolUseId: params.toolUseId,
        title:
          params.role ||
          params.subagentType ||
          params.fallbackTitle ||
          "Subagent",
        ...(params.subagentType ? { subagentType: params.subagentType } : {}),
        ...(params.prompt ? { prompt: params.prompt } : {}),
        brainDir,
        parentNativeId: nativeId || undefined,
        startedAt: params.startedAt || nowIso,
        status: "running",
        ownerPid: process.pid,
        ...(sandboxed ? { sandboxed: true } : {}),
        heartbeatAt: nowIso,
      };
      turnSubagents.set(entry.taskId, entry);
      markAntigravitySubagentRunning(entry.taskId);
      upsertAntigravitySubagentRecord(sessionsRoot, session.id, entry);
      recordNativeWork(
        session.id,
        antigravitySubagentWork(
          {
            taskId: entry.taskId,
            title: entry.title,
            startedAt: entry.startedAt,
            status: "running",
          },
          {
            sessionId: nativeId || session.nativeSessionId || "",
            version: antigravityVersion,
          },
        ),
      );
      ensureSubagentPolling();
      await emit(processLabels.startingSubtask, entry.title, undefined, {
        taskId: entry.taskId,
        taskType: "local_agent",
        toolUseId: entry.toolUseId,
        ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
        ...(entry.prompt ? { prompt: entry.prompt } : {}),
      });
    };
    const seedHistoricalSubagents = async (existingTranscript: string) => {
      if (!existingTranscript) return;
      const existingManifest =
        readAntigravitySubagentManifest(sessionsRoot, session.id) ?? [];
      const knownInManifest = new Set(
        existingManifest.map((item) => item.taskId),
      );
      for (const item of discoverAntigravitySubagentsInParentTranscript(
        existingTranscript,
      )) {
        baselineSubagentIds.add(item.conversationId);
        if (knownInManifest.has(item.conversationId)) continue;
        const entry: AntigravitySubagentRecord = {
          taskId: item.conversationId,
          toolUseId: `invoke_subagent_${item.conversationId}`,
          title: item.role || item.subagentType || "Subagent",
          ...(item.subagentType ? { subagentType: item.subagentType } : {}),
          ...(item.prompt ? { prompt: item.prompt } : {}),
          brainDir,
          parentNativeId: nativeId || undefined,
          startedAt: item.startedAt || new Date().toISOString(),
        };
        const state = await inspectAntigravitySubagentState(
          entry,
          existingTranscript,
        );
        upsertAntigravitySubagentRecord(sessionsRoot, session.id, {
          ...entry,
          status: state.completed ? "completed" : "failed",
          ...(state.summary ? { summary: state.summary } : {}),
          ...(state.usage ? { usage: state.usage } : {}),
        });
        knownInManifest.add(item.conversationId);
      }
    };
    const syncTurnSubagents = (
      parentTranscript?: string,
      options?: { requireCallMatch?: boolean },
    ): Promise<void> => {
      subagentSyncChain = subagentSyncChain
        .then(async () => {
          const transcriptText =
            parentTranscript ??
            (nativeId
              ? await readAntigravityTranscript(resolvedProfileId, nativeId)
              : "");
          if (!transcriptText) return;
          for (const item of discoverAntigravitySubagentsInParentTranscript(
            transcriptText,
          )) {
            if (
              baselineSubagentIds.has(item.conversationId) ||
              turnSubagents.has(item.conversationId)
            ) {
              continue;
            }
            const unmatched = invokeSubagentCalls.find(
              (call) => !call.matchedTaskId,
            );
            if (!unmatched && options?.requireCallMatch) {
              continue;
            }
            if (unmatched) unmatched.matchedTaskId = item.conversationId;
            const rawDetails = parseInvokeSubagentInput(unmatched?.rawInput);
            await registerTurnSubagent({
              conversationId: item.conversationId,
              toolUseId:
                unmatched?.callId || `invoke_subagent_${item.conversationId}`,
              role: item.role ?? rawDetails.role,
              subagentType: item.subagentType ?? rawDetails.subagentType,
              prompt: item.prompt ?? rawDetails.prompt,
              fallbackTitle: unmatched?.title,
              startedAt: item.startedAt,
            });
          }
        })
        .catch(() => undefined);
      return subagentSyncChain;
    };
    const pollSubagents = async (parentTranscript?: string) => {
      const hasUnmatchedInvokes = invokeSubagentCalls.some(
        (call) => !call.matchedTaskId,
      );
      const hasUnsettled = turnSubagents.size > settledSubagents.size;
      if (
        !hasUnmatchedInvokes &&
        !hasUnsettled &&
        parentTranscript === undefined
      )
        return;
      const transcriptText =
        parentTranscript ??
        (nativeId
          ? await readAntigravityTranscript(resolvedProfileId, nativeId)
          : "");
      await syncTurnSubagents(transcriptText);
      const nowMs = Date.now();
      const refreshHeartbeat = nowMs - lastSubagentHeartbeatAt >= 15_000;
      const heartbeatIso = refreshHeartbeat
        ? new Date(nowMs).toISOString()
        : undefined;
      for (const entry of turnSubagents.values()) {
        if (settledSubagents.has(entry.taskId)) continue;
        const state = await inspectAntigravitySubagentState(
          entry,
          transcriptText,
        );
        if (state.completed) {
          await settleSubagent(entry, "completed", state.summary, state.usage);
        } else if (heartbeatIso) {
          upsertAntigravitySubagentRecord(sessionsRoot, session.id, {
            ...entry,
            status: "running",
            ownerPid: process.pid,
            ...(sandboxed ? { sandboxed: true } : {}),
            heartbeatAt: heartbeatIso,
          });
        }
      }
      if (refreshHeartbeat) lastSubagentHeartbeatAt = nowMs;
    };
    const ensureSubagentPolling = () => {
      if (subagentPollTimer) return;
      subagentPollTimer = setInterval(() => {
        if (subagentPollInFlight) return;
        const hasPending =
          invokeSubagentCalls.some((call) => !call.matchedTaskId) ||
          turnSubagents.size > settledSubagents.size;
        if (!hasPending) return;
        subagentPollInFlight = true;
        void pollSubagents()
          .catch(() => undefined)
          .finally(() => {
            subagentPollInFlight = false;
          });
      }, 2000);
      subagentPollTimer.unref();
    };
    const mountedSkills = getRuntimeSkillAdapter(
      "antigravity",
    ).mountWorkspaceSkills(managedSkills, {
      workspacePath: cwd,
      profileId: resolvedProfileId,
      turnDir: dir,
    });
    disposeSkills = mountedSkills.dispose;
    const geminiDir = mountedSkills.geminiDir;
    const invocation = await antigravityInvocationWithProxy(resolvedProfileId, {
      geminiDir,
      baseEnv: withoutSessionToken(sessionEnvironment(cwd, profile, session)),
    });
    const permission = antigravityRunChoices(session, profile)[
      "permission mode"
    ];
    const bypass = permission === "bypassPermissions";
    if (bypass) invocation.args.push("--dangerously-skip-permissions");
    // Set once the turn may have changed something outside the conversation
    // (a question to the person), so re-sending the prompt after a provider
    // failure could repeat it. Tool calls that may change something are
    // judged per call in `unsafeTools`, as their details arrive.
    let unsafeToRepeat = false;
    const unsafeTools = new Set<string>();
    const toolKinds = new Map<string, string>();
    // From the Foundry MCP bridge's catalog and this turn's MCP config.
    let foundryReadOnlyTools = new Set<string>();
    let mcpServerNames: string[] = [];
    let terminalText = "";
    let terminalMessageId: string | undefined;
    // The agy message the last chunk belonged to ("step-<n>").
    let lastMessageId: string | undefined;
    // Messages steered into the turn that the model has not read yet: each is
    // read by the first model response after the one it arrived during.
    let unreadSteers: Array<{
      blocks: PromptBlocks;
      inputId?: string;
      during?: string;
    }> = [];
    const steersRead = async (steers: typeof unreadSteers) => {
      unreadSteers = unreadSteers.filter((entry) => !steers.includes(entry));
      for (const { inputId: id } of steers)
        if (id) await emit(sessionEventLabels.steerConsumed, id, "info");
    };
    // Whether this attempt streamed model output, and whether it had when
    // the last native warning started.
    let attemptOutput = false;
    let outputBeforeWarning = false;
    const openClient = () =>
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
            if (update.messageId && update.messageId !== lastMessageId) {
              const messageId = String(update.messageId);
              const read = unreadSteers.filter(
                (entry) => entry.during && entry.during !== messageId,
              );
              for (const entry of unreadSteers) entry.during ??= messageId;
              lastMessageId = messageId;
              if (read.length) {
                // The answer to a steered message stands below it in the chat.
                streamKind = "";
                await steersRead(read);
              }
            }
            if (update.content?.type !== "text") {
              attemptOutput = true;
              return;
            }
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
                terminalText = "";
                outputBeforeWarning = attemptOutput;
              }
              terminalText += update.content.text;
              terminalMessageId = update.messageId;
              response = streamText;
            }
            attemptOutput = true;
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
            attemptOutput = true;
            if (typeof update.kind === "string")
              toolKinds.set(update.toolCallId, update.kind);
            if (update.rawInput !== undefined)
              toolRawInputs.set(update.toolCallId, update.rawInput);
            if (
              readOnlyToolKinds.has(toolKinds.get(update.toolCallId) ?? "") ||
              readOnlyFoundryMcpCall(
                update.title ?? tools.get(update.toolCallId)?.title,
                toolRawInputs.get(update.toolCallId),
                foundryReadOnlyTools,
                mcpServerNames,
              )
            )
              unsafeTools.delete(update.toolCallId);
            else unsafeTools.add(update.toolCallId);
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
            const { displayText, resultText } = extractAcpToolText(update);
            const message: TranscriptMessage = {
              id: update.toolCallId,
              callId: update.toolCallId,
              kind: "tool",
              status,
              title: update.title ?? previous?.title,
              text: displayText || previous?.text || update.title || "",
            };
            tools.set(update.toolCallId, message);
            await emit(
              "Antigravity tool",
              message.title ?? "",
              undefined,
              undefined,
              message,
            );
            const isInvoke = isInvokeSubagentTool(
              message.title ?? update.title,
            );
            if (isInvoke) {
              let callRecord = invokeSubagentCalls.find(
                (call) => call.callId === update.toolCallId,
              );
              if (!callRecord) {
                callRecord = {
                  callId: update.toolCallId,
                  rawInput:
                    update.rawInput ?? toolRawInputs.get(update.toolCallId),
                  title: message.title,
                };
                invokeSubagentCalls.push(callRecord);
              } else {
                if (update.rawInput !== undefined) {
                  callRecord.rawInput = update.rawInput;
                }
                if (message.title) callRecord.title = message.title;
              }
              ensureSubagentPolling();
            }
            const spawned = parseInvokeSubagentResult(resultText);
            if (spawned && !turnSubagents.has(spawned.conversationId)) {
              const callRecord = invokeSubagentCalls.find(
                (call) => call.callId === update.toolCallId,
              );
              if (callRecord) callRecord.matchedTaskId = spawned.conversationId;
              let details = parseInvokeSubagentInput(
                update.rawInput ?? toolRawInputs.get(update.toolCallId),
              );
              if (!details.role && nativeId) {
                const transcriptText = await readAntigravityTranscript(
                  resolvedProfileId,
                  nativeId,
                );
                const fallback = lookupInvokeSubagentInParentTranscript(
                  transcriptText,
                  spawned.conversationId,
                );
                details = {
                  role: details.role ?? fallback.role,
                  subagentType: details.subagentType ?? fallback.subagentType,
                  prompt: details.prompt ?? fallback.prompt,
                };
              }
              await registerTurnSubagent({
                conversationId: spawned.conversationId,
                toolUseId: update.toolCallId,
                role: details.role,
                subagentType: details.subagentType,
                prompt: details.prompt,
                fallbackTitle: message.title,
              });
            } else if (isInvoke && status === "completed") {
              // Real `agy acp` omits `Created the following subagent:` from
              // `tool_call_update.content`; read the parent transcript where
              // `agy` synchronously records the spawned subagent conversationId.
              await syncTurnSubagents(undefined, { requireCallMatch: true });
              const stillUnmatched = invokeSubagentCalls.some(
                (call) => !call.matchedTaskId,
              );
              if (stillUnmatched) {
                clearTimeout(subagentRetryTimer);
                subagentRetryTimer = setTimeout(() => {
                  void syncTurnSubagents(undefined, {
                    requireCallMatch: true,
                  }).catch(() => undefined);
                }, 300);
                subagentRetryTimer.unref();
              }
            }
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
          unsafeToRepeat = true;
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
                ...questionRecommendation(options[0]?.name),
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
          unsafeToRepeat = true;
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
    const mcpToken = sessionAmbientEnvironment(
      session.id,
    ).FOUNDRY_SESSION_TOKEN;
    let readyFile: string | undefined;
    let acpStarted: number | undefined;
    const connect = async () => {
      readyFile = undefined;
      if (mcpToken && geminiDir) {
        const marker = join(geminiDir, `foundry-mcp-${randomUUID()}.ready`);
        try {
          mcpTokenSource = await serveFoundryMcpToken(mcpToken);
          mcpServerNames = await configureFoundryMcp(
            session,
            geminiDir,
            join(antigravityHome(resolvedProfileId), ".gemini"),
            mcpTokenSource.url,
            marker,
          );
          readyFile = marker;
        } catch {
          // Handle MCP setup failure the same way as a missing marker.
        }
      }
      cancel.signal.throwIfAborted();
      const start = trace ? performance.now() : undefined;
      acpStarted = trace ? Date.now() : undefined;
      client = openClient();
      trace?.mark("native.start", {}, start);
      return client;
    };
    let acp = await connect();
    let promptCapabilities: Record<string, boolean> = {};
    const pendingSteers: Array<{
      blocks: PromptBlocks;
      inputId?: string;
    }> = [];
    // The turn's latest session/prompt. agy adds a prompt sent while a turn
    // runs to that turn, for the model's next request: the prompt before it
    // is answered at once and the new one is answered when the turn ends.
    let activePrompt: Promise<Record<string, unknown>> | undefined;
    const submitPrompt = (blocks: PromptBlocks) => {
      const previous = activePrompt;
      const sent: Promise<Record<string, unknown>> = acp
        .request("session/prompt", { sessionId: nativeId, prompt: blocks })
        .catch((error) => {
          // Refused before anyone waits on it: the turn goes on without it.
          if (activePrompt === sent && promptNotAdded.test(String(error)))
            activePrompt = previous;
          throw error;
        });
      activePrompt = sent;
      return { previous, sent };
    };
    /** The end of the turn: the answer to the last prompt it took. */
    const turnResult = async () => {
      let usage: unknown;
      const counted = new Set<Promise<unknown>>();
      for (;;) {
        const current = activePrompt!;
        let result: Record<string, unknown> | undefined;
        try {
          result = await current;
        } catch (error) {
          if (activePrompt === current) throw error;
        }
        if (result && !counted.has(current))
          usage = addAcpUsage(usage, result.usage);
        counted.add(current);
        if (result && activePrompt === current) {
          // From here on a message waits for the next turn.
          prompting = false;
          return usage ? { ...result, usage } : result;
        }
      }
    };
    /**
     * What to send after an interrupt: its messages, after any the canceled
     * turn had been given but not read (canceling drops those).
     */
    const takePendingSteers = async (): Promise<PromptBlocks> => {
      const steers = [...unreadSteers, ...pendingSteers.splice(0)];
      await steersRead(steers);
      return steers.flatMap((entry) => entry.blocks);
    };
    let steering: Promise<unknown> = Promise.resolve();
    /** Adds a message to the running turn, once agy says it took it. */
    const steerIntoTurn = (blocks: PromptBlocks, steerInputId?: string) => {
      const run = steering.then(async () => {
        // agy takes no prompt while the turn waits for the person's answer.
        if (
          cancel.signal.aborted ||
          !prompting ||
          !activePrompt ||
          answers.size
        )
          throw new SessionNotSteerableError();
        const entry = {
          blocks,
          inputId: steerInputId,
          during: lastMessageId,
        };
        const { previous, sent } = submitPrompt(blocks);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            previous!.then(
              () => undefined,
              () => sent,
            ),
            sent,
            new Promise((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new ControlOutcomeUnknownError(
                      "Antigravity did not say whether it took the message. Check the chat before sending it again.",
                    ),
                  ),
                steerAcceptMs,
              );
              timer.unref();
            }),
          ]);
        } catch (error) {
          sent.catch(() => undefined);
          if (promptNotAdded.test(String(error)))
            throw new SessionNotSteerableError();
          throw error;
        } finally {
          clearTimeout(timer);
        }
        unreadSteers.push(entry);
        // A turn sent again after a provider failure carries all it was told.
        prompt = [...(prompt ?? []), ...blocks];
      });
      steering = run.catch(() => undefined);
      return run;
    };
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
    stopSteer = registerActiveSessionSteerTarget(
      session.id,
      takingChoices(
        {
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
                    steerInputId
                      ? sessionInputEventId(steerInputId)
                      : undefined,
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
            if (cancel.signal.aborted || !prompting || !nativeId) {
              throw new SessionNotSteerableError();
            }
            const trimmed = text.trim();
            if (
              !trimmed &&
              !attachments?.length &&
              !options?.annotations?.length
            ) {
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
            // Only an interrupt cancels what agy is doing (its tools, subagents and
            // background tasks with it) and starts over with the message.
            const interrupts = options?.delivery === "interrupt";
            if (!interrupts) await steerIntoTurn(blocks, steerInputId);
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
            if (!interrupts) return;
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
        },
        (choices) => antigravityWaitingChoices(session, profile, choices),
        emit,
      ),
    );
    await emitSetup();
    const retries: Record<RetryClass, number> = {
      auth: 0,
      transient: 0,
      invalidArgument: 0,
    };
    let prompt: PromptBlocks | undefined;
    let baselineStepIndex = -1;
    let lastAcpResult: Record<string, unknown> = {};
    let acpReady = false;
    let mcpRetried = false;
    let mcpWarned = false;
    let sessionCapabilities: Record<string, unknown> | undefined;
    // A fork starts as agy's own copy of the source conversation. Without that
    // copy it starts from the conversation Foundry keeps of the source.
    let forkedConversation: string | undefined;
    const forkSource = async (setup: { cwd: string; mcpServers: never[] }) => {
      const source = session.forkNativeSessionId?.trim();
      if (!source) return;
      let missing = "This Antigravity version cannot fork a conversation";
      if (sessionCapabilities?.fork) {
        try {
          return await acp.request("session/fork", {
            ...setup,
            sessionId: source,
          });
        } catch (error) {
          if (!/session not found/i.test(String(error))) throw error;
          missing = "This device no longer has the conversation to fork";
        }
      }
      forkedConversation = await foundryConversation(session);
      await emit(
        "Started a new native session",
        `${missing}; ${
          forkedConversation === undefined
            ? "the Foundry conversation could not be read, so it starts without it."
            : "it was given the Foundry conversation."
        }`,
        "warning",
      );
      return undefined;
    };
    for (;;) {
      if (!acpReady) {
        const initStart = trace ? performance.now() : undefined;
        const { agentCapabilities, agentInfo } = await acp.initialize({
          elicitation: true,
        });
        if (trace && typeof agentInfo?.version === "string")
          trace.nativeVersion = agentInfo.version;
        promptCapabilities = agentCapabilities.promptCapabilities ?? {};
        sessionCapabilities = agentCapabilities.sessionCapabilities;
        const setup = { cwd, mcpServers: [] as never[] };
        const mcpDeadline = performance.now() + mcpReadinessSeconds * 1000;
        const opened = nativeId
          ? await acp.request(
              sessionCapabilities?.resume ? "session/resume" : "session/load",
              { ...setup, sessionId: nativeId },
            )
          : ((await forkSource(setup)) ??
            (await acp.request("session/new", setup)));
        trace?.mark("native.init", {}, initStart);
        nativeId ||= opened.sessionId;
        if (!nativeId)
          throw new Error("Antigravity returned no native session id.");
        if (mcpToken) {
          const mcpStart = trace ? performance.now() : undefined;
          const ready = readyFile
            ? await waitForFoundryMcp(readyFile, mcpDeadline, cancel.signal)
            : false;
          trace?.mark("native.mcp_wait", {}, mcpStart);
          let marker: Record<string, unknown> | undefined;
          if (ready && readyFile) {
            try {
              marker = JSON.parse(await readFile(readyFile, "utf8"));
            } catch {
              // An older CLI or a marker still being written has no details.
            }
          }
          const listed = marker?.readOnlyTools;
          foundryReadOnlyTools = new Set(
            Array.isArray(listed)
              ? listed.filter(
                  (name): name is string => typeof name === "string",
                )
              : [],
          );
          if (marker && trace) {
            const data = marker as Record<
              string,
              { at: number; durationMs: number } | undefined
            >;
            const stages = [
              ["token", "native.mcp_token"],
              ["initialized", "native.mcp_initialize"],
              ["catalog", "native.mcp_catalog"],
            ] as const;
            for (const [stage, phase] of stages) {
              const point = data[stage];
              if (
                point &&
                Number.isFinite(point.at) &&
                Number.isFinite(point.durationMs) &&
                point.at >= (acpStarted ?? 0) &&
                point.at <= Date.now() &&
                point.durationMs >= 0
              ) {
                trace.mark(
                  phase,
                  { durationMs: point.durationMs },
                  undefined,
                  point.at,
                );
              }
            }
            if (
              acpStarted !== undefined &&
              data.token &&
              data.token.at >= acpStarted &&
              data.token.at <= Date.now()
            )
              trace.mark(
                "native.mcp_bridge_start",
                { durationMs: data.token.at - acpStarted },
                undefined,
                acpStarted,
              );
          }
          mcpTokenSource?.close();
          if (!ready && !mcpRetried) {
            mcpRetried = true;
            acp.close();
            acp = await connect();
            continue;
          }
          if (!ready && !mcpWarned) {
            mcpWarned = true;
            await emit(
              "Foundry tools unavailable",
              "Foundry tools did not load for this turn after reconnecting. Antigravity will continue without them.",
              "warning",
            );
          }
        }
        if (!prompt) {
          report(nativeId);
          const existingTranscript = await readAntigravityTranscript(
            resolvedProfileId,
            nativeId,
          );
          await seedHistoricalSubagents(existingTranscript);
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
          if (!option) {
            if (category === "thought_level") continue;
            throw new Error(
              `Antigravity did not advertise a ${category} option.`,
            );
          }
          if (category === "thought_level" && Array.isArray(option.options)) {
            const allowed = option.options
              .flatMap(
                (entry: {
                  value?: string;
                  options?: Array<{ value?: string }>;
                }) => entry.options ?? [entry],
              )
              .flatMap((entry: { value?: string }) =>
                typeof entry.value === "string" && entry.value
                  ? [entry.value]
                  : [],
              );
            if (allowed.length > 0 && !allowed.includes(value)) {
              continue;
            }
          }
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
      prompt ??= await promptBlocks(
        forkedConversation === undefined
          ? session
          : {
              ...session,
              input: { ...input, importedContext: forkedConversation },
            },
        promptCapabilities,
      );
      promptSentAt = Date.now();
      firstTokenAt = undefined;
      runningToolIds.clear();
      toolIntervalStart = undefined;
      toolMs = 0;
      promptWaitMs = 0;
      prompting = true;
      let result: Record<string, unknown> | undefined;
      try {
        trace?.mark("native.prompt_submit");
        activePrompt = undefined;
        submitPrompt(prompt);
        result = await turnResult();
      } catch (error) {
        prompting = false;
        clearTimeout(steerCancelDeadline);
        runningToolIds.clear();
        flushToolInterval();
        if (!cancel.signal.aborted && pendingSteers.length > 0) {
          // Fallback close while cancelling for an interrupt steer: reconnect
          // warm via session/resume and immediately run the steered prompt.
          prompt = await takePendingSteers();
          acp.close();
          acp = await connect();
          acpReady = false;
          streamKind = "";
          response = "";
          terminalText = "";
          attemptOutput = outputBeforeWarning = false;
          unsafeToRepeat = false;
          unsafeTools.clear();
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
        prompt = await takePendingSteers();
        streamKind = "";
        response = "";
        terminalText = "";
        attemptOutput = outputBeforeWarning = false;
        unsafeToRepeat = false;
        unsafeTools.clear();
        continue;
      }
      if (result.stopReason === "cancelled")
        throw new AgentSessionCanceledError();
      const failure = terminalFailure(
        terminalText,
        profile.label || resolvedProfileId,
        session.model || profile.model,
        outputBeforeWarning,
        /(?:^|\n)\s*(?:⚠|User location)[^\n]*\s*$/i.test(terminalText)
          ? await terminalMessageAuthor(terminalMessageId, () =>
              readAntigravityTranscript(resolvedProfileId, nativeId),
            )
          : undefined,
      );
      if (!failure) {
        await steersRead(unreadSteers);
        break;
      }
      const retry = failure.retry;
      if (!retry || !sessionCapabilities?.resume)
        throw new Error(failure.reason);
      if (unsafeToRepeat || unsafeTools.size > 0)
        throw new Error(
          failure.reason +
            " Not retried automatically: this turn had already run tools that can change things. Send the message again to continue.",
        );
      if (retries[retry] >= retryLimits[retry])
        throw new Error(
          failure.reason +
            ` (still failing after ${retries[retry]} automatic ${retries[retry] === 1 ? "retry" : "retries"})`,
        );
      retries[retry]++;
      // A divider in the chat: the turn starts over, so text it already
      // streamed may appear again below.
      await emit(
        processLabels.modelRetry,
        `${failure.reason} Retrying the turn (${retries[retry]} of ${retryLimits[retry]}).`,
        "warning",
        undefined,
        {
          id: `turn_retry_${randomUUID()}`,
          kind: "boundary",
          text: processLabels.turnRetry,
        },
      );
      await delay(3500, undefined, { signal: cancel.signal });
      acp.close();
      acp = await connect();
      acpReady = false;
      streamKind = "";
      response = "";
      terminalText = "";
      attemptOutput = outputBeforeWarning = false;
    }
    const turnEndedAt = Date.now();
    const afterTranscript = await readAntigravityTranscript(
      resolvedProfileId,
      nativeId,
    );
    await syncTurnSubagents(afterTranscript);
    await pollSubagents(afterTranscript);
    for (const entry of turnSubagents.values()) {
      if (!settledSubagents.has(entry.taskId)) {
        const state = await inspectAntigravitySubagentState(
          entry,
          afterTranscript,
        );
        await settleSubagent(
          entry,
          state.completed ? "completed" : "failed",
          state.summary,
          state.usage,
        );
      }
    }
    const transcriptSteps = parseAntigravityPlannerSteps(
      afterTranscript,
      baselineStepIndex,
    );
    if (trace) {
      for (const step of transcriptSteps) {
        const at = Date.parse(step.createdAt ?? "");
        if (Number.isFinite(at))
          trace.mark(
            "model.planner_record",
            { requestId: `agy_step_${step.stepIndex}` },
            undefined,
            at,
          );
      }
    }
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
    clearTimeout(subagentRetryTimer);
    clearInterval(subagentPollTimer);
    const endedAt = new Date().toISOString();
    const fallbackVersion = nativeCli("antigravity").version || "unknown";
    for (const entry of turnSubagents.values()) {
      if (!settledSubagents.has(entry.taskId)) {
        settledSubagents.set(entry.taskId, "failed");
        markAntigravitySubagentEnded(entry.taskId);
        upsertAntigravitySubagentRecord(sessionsRoot, session.id, {
          ...entry,
          status: "failed",
        });
        recordNativeWork(
          session.id,
          antigravitySubagentWork(
            {
              taskId: entry.taskId,
              title: entry.title,
              startedAt: entry.startedAt,
              status: "failed",
              endedAt,
            },
            {
              sessionId: nativeId || session.nativeSessionId || "",
              version: fallbackVersion,
            },
          ),
        );
      }
    }
    unregisterWork?.();
    stopCancel();
    stopSteer();
    cancel.abort();
    client?.close();
    mcpTokenSource?.close();
    disposeSkills?.();
    release();
  }
}
