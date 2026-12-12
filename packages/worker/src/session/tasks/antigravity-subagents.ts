import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  subagentResponseFingerprint,
  type AgentSubagentDigest,
  type AgentSubagentSummary,
  type AgentSubagentTranscript,
  type AgentSubagentTranscriptMessage,
  type SubagentUsage,
  type WorkStatus,
} from "@bd777/foundry-protocol";
import {
  antigravityRequestUsage,
  antigravityTranscriptRecord,
} from "../chat/transcript-adapters/antigravity.js";
import { isInside } from "../../platform/paths.js";
import { record, string } from "../../platform/json-values.js";
import { writePrivateJSONAtomic } from "../../platform/storage.js";

const maxToolResultCharacters = 6000;
const maxTranscriptCharacters = 512 * 1024;
const manifestFileName = "antigravity-subagents.json";
const subagentHeartbeatTtlMs = 45_000;

export interface AntigravitySubagentRecord {
  taskId: string;
  toolUseId: string;
  title: string;
  subagentType?: string;
  prompt?: string;
  brainDir: string;
  parentNativeId?: string;
  startedAt: string;
  /** Lifecycle status recorded by the parent turn ("running" while live). */
  status?: "running" | "completed" | "failed";
  /** Host PID owning the live parent turn (used cross-process by the daemon). */
  ownerPid?: number;
  /** True when the turn ran in a sandboxed child whose PID may be namespaced. */
  sandboxed?: boolean;
  /** Periodic liveness timestamp updated while the parent turn is running. */
  heartbeatAt?: string;
  summary?: string;
  usage?: SubagentUsage;
}

interface AntigravitySubagentManifest {
  subagents: AntigravitySubagentRecord[];
}

const activeAntigravitySubagents = new Set<string>();

export function markAntigravitySubagentRunning(taskId: string): void {
  if (taskId) activeAntigravitySubagents.add(taskId);
}

export function markAntigravitySubagentEnded(taskId: string): void {
  activeAntigravitySubagents.delete(taskId);
}

export function isAntigravitySubagentRunning(taskId: string): boolean {
  return activeAntigravitySubagents.has(taskId);
}

function isProcessAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Whether an Antigravity subagent is currently live, working both in-process
 * (execution-host) and cross-process (daemon reading the persisted manifest).
 */
export function isAntigravitySubagentLive(
  entry: Pick<
    AntigravitySubagentRecord,
    "taskId" | "status" | "ownerPid" | "sandboxed" | "heartbeatAt"
  >,
  nowMs = Date.now(),
): boolean {
  if (entry.status === "completed" || entry.status === "failed") return false;
  if (isAntigravitySubagentRunning(entry.taskId)) return true;
  if (entry.status !== "running") return false;
  if (
    !entry.sandboxed &&
    typeof entry.ownerPid === "number" &&
    entry.ownerPid > 1
  ) {
    return isProcessAlive(entry.ownerPid);
  }
  if (entry.heartbeatAt) {
    const at = Date.parse(entry.heartbeatAt);
    if (Number.isFinite(at) && nowMs - at < subagentHeartbeatTtlMs) {
      return true;
    }
  }
  return false;
}

function manifestPath(sessionsRoot: string, sessionId: string): string {
  if (
    !sessionId.trim() ||
    !isInside(sessionsRoot, resolve(sessionsRoot, sessionId))
  ) {
    throw new Error("invalid subagent transcript target");
  }
  return resolve(sessionsRoot, sessionId, manifestFileName);
}

export function readAntigravitySubagentManifest(
  sessionsRoot: string,
  sessionId: string,
): AntigravitySubagentRecord[] | undefined {
  const path = manifestPath(sessionsRoot, sessionId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf8"),
    ) as AntigravitySubagentManifest;
    return Array.isArray(parsed?.subagents) ? parsed.subagents : [];
  } catch {
    return [];
  }
}

export function upsertAntigravitySubagentRecord(
  sessionsRoot: string,
  sessionId: string,
  entry: AntigravitySubagentRecord,
): void {
  const path = manifestPath(sessionsRoot, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  const existing =
    readAntigravitySubagentManifest(sessionsRoot, sessionId) ?? [];
  const idx = existing.findIndex((item) => item.taskId === entry.taskId);
  const next = [...existing];
  if (idx >= 0) {
    next[idx] = {
      ...existing[idx]!,
      ...entry,
      title: entry.title || existing[idx]!.title,
      subagentType: entry.subagentType || existing[idx]!.subagentType,
      prompt: entry.prompt || existing[idx]!.prompt,
      brainDir: entry.brainDir || existing[idx]!.brainDir,
      parentNativeId: entry.parentNativeId || existing[idx]!.parentNativeId,
      status: entry.status ?? existing[idx]!.status,
      ownerPid:
        entry.status === "completed" || entry.status === "failed"
          ? undefined
          : (entry.ownerPid ?? existing[idx]!.ownerPid),
      sandboxed:
        entry.status === "completed" || entry.status === "failed"
          ? undefined
          : (entry.sandboxed ?? existing[idx]!.sandboxed),
      heartbeatAt:
        entry.status === "completed" || entry.status === "failed"
          ? undefined
          : (entry.heartbeatAt ?? existing[idx]!.heartbeatAt),
      summary: entry.summary ?? existing[idx]!.summary,
      usage: entry.usage ?? existing[idx]!.usage,
    };
  } else {
    next.push(entry);
  }
  writePrivateJSONAtomic(path, { subagents: next });
}

function extractBalancedJsonObject(
  text: string,
  startIndex: number,
): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return undefined;
}

/**
 * Extracts `{ conversationId, logAbsoluteUri }` from the tool result emitted by
 * Antigravity's native `invoke_subagent` tool.
 */
export function parseInvokeSubagentResult(
  text: string | undefined,
): { conversationId: string; logAbsoluteUri?: string } | undefined {
  if (!text) return undefined;
  const marker = text.indexOf("Created the following subagent:");
  if (marker < 0) return undefined;
  const braceStart = text.indexOf("{", marker);
  if (braceStart >= 0) {
    const jsonSlice = extractBalancedJsonObject(text, braceStart);
    if (jsonSlice) {
      try {
        const parsed = JSON.parse(jsonSlice) as Record<string, unknown>;
        const conversationId = string(parsed.conversationId).trim();
        if (conversationId) {
          const logAbsoluteUri =
            string(parsed.logAbsoluteUri).trim() || undefined;
          return { conversationId, logAbsoluteUri };
        }
      } catch {
        // Fall through to regex fallback below.
      }
    }
  }
  const tail = text.slice(marker);
  const idMatch = /"conversationId"\s*:\s*"([^"]+)"/.exec(tail);
  const conversationId = idMatch?.[1]?.trim();
  if (!conversationId) return undefined;
  const uriMatch = /"logAbsoluteUri"\s*:\s*"([^"]+)"/.exec(tail);
  return {
    conversationId,
    ...(uriMatch?.[1]?.trim() ? { logAbsoluteUri: uriMatch[1].trim() } : {}),
  };
}

function unquoteJsonString(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

/** Extracts Role, TypeName, and Prompt from ACP rawInput or transcript tool_calls args. */
export function parseInvokeSubagentInput(rawInput: unknown): {
  role?: string;
  subagentType?: string;
  prompt?: string;
} {
  const input = record(rawInput);
  const role = unquoteJsonString(input.Role ?? input.role) || undefined;
  const subagentType =
    unquoteJsonString(input.TypeName ?? input.typeName) || undefined;
  const prompt = unquoteJsonString(input.Prompt ?? input.prompt) || undefined;
  return { role, subagentType, prompt };
}

export interface DiscoveredAntigravitySubagent {
  conversationId: string;
  logAbsoluteUri?: string;
  role?: string;
  subagentType?: string;
  prompt?: string;
  startedAt?: string;
}

/**
 * Discovers every native subagent created in a parent Antigravity session's
 * `transcript.jsonl`. Real `agy acp` emits `tool_call_update` with empty
 * `content` for `invoke_subagent` (only `title: "Run invoke_subagent"`), so
 * the parent transcript's `PLANNER_RESPONSE` + `GENERIC` pair is the
 * authoritative record of spawned subagents and their metadata.
 */
export function discoverAntigravitySubagentsInParentTranscript(
  parentTranscript: string,
): DiscoveredAntigravitySubagent[] {
  if (!parentTranscript) return [];
  const discovered: DiscoveredAntigravitySubagent[] = [];
  const seen = new Set<string>();
  let pendingCalls: Array<{
    role?: string;
    subagentType?: string;
    prompt?: string;
  }> = [];
  let genericOffset = 0;

  for (const line of parentTranscript.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = string(envelope.type);
    if (type === "PLANNER_RESPONSE" && Array.isArray(envelope.tool_calls)) {
      const invokeCalls = envelope.tool_calls
        .map((rawCall) => record(rawCall))
        .filter((call) => string(call.name) === "invoke_subagent")
        .map((call) => parseInvokeSubagentInput(call.args));
      if (invokeCalls.length > 0) {
        pendingCalls = invokeCalls;
        genericOffset = 0;
      }
    } else if (type === "GENERIC") {
      const content = string(envelope.content);
      const spawned = parseInvokeSubagentResult(content);
      if (!spawned) continue;
      const matched =
        pendingCalls.length > 0
          ? (pendingCalls[genericOffset] ?? pendingCalls[0] ?? {})
          : {};
      if (pendingCalls.length > 0) genericOffset += 1;
      if (seen.has(spawned.conversationId)) continue;
      seen.add(spawned.conversationId);
      const createdAt = string(envelope.created_at).trim() || undefined;
      discovered.push({
        conversationId: spawned.conversationId,
        ...(spawned.logAbsoluteUri
          ? { logAbsoluteUri: spawned.logAbsoluteUri }
          : {}),
        ...(matched.role ? { role: matched.role } : {}),
        ...(matched.subagentType ? { subagentType: matched.subagentType } : {}),
        ...(matched.prompt ? { prompt: matched.prompt } : {}),
        ...(createdAt ? { startedAt: createdAt } : {}),
      });
    }
  }
  return discovered;
}

/**
 * Fallback lookup when ACP omits rawInput on invoke_subagent: pairs the
 * GENERIC step naming `conversationId` with the matching invoke_subagent call
 * in the immediately preceding PLANNER_RESPONSE of the parent transcript.
 */
export function lookupInvokeSubagentInParentTranscript(
  parentTranscript: string,
  conversationId: string,
): { role?: string; subagentType?: string; prompt?: string } {
  if (!parentTranscript || !conversationId) return {};
  const match = discoverAntigravitySubagentsInParentTranscript(
    parentTranscript,
  ).find((item) => item.conversationId === conversationId);
  if (!match) return {};
  return {
    ...(match.role ? { role: match.role } : {}),
    ...(match.subagentType ? { subagentType: match.subagentType } : {}),
    ...(match.prompt ? { prompt: match.prompt } : {}),
  };
}

function truncateToolResult(content: string): string {
  return content.length > maxToolResultCharacters
    ? `${content.slice(0, maxToolResultCharacters)}\n\n… tool output truncated`
    : content;
}

export function antigravitySubagentTranscriptPath(
  brainDir: string,
  taskId: string,
): string {
  return join(
    brainDir,
    taskId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

interface ParsedSubagentTranscript {
  messages: AgentSubagentTranscriptMessage[];
  responseTexts: string[];
  usage?: SubagentUsage;
  completed: boolean;
  summary?: string;
}

async function readParsedSubagentTranscript(
  entry: AntigravitySubagentRecord,
): Promise<ParsedSubagentTranscript> {
  const path = antigravitySubagentTranscriptPath(entry.brainDir, entry.taskId);
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return {
      messages: [],
      responseTexts: [],
      completed: entry.status === "completed",
      summary: entry.summary,
      usage: entry.usage,
    };
  }
  const messages: AgentSubagentTranscriptMessage[] = [];
  const responseTexts: string[] = [];
  let charCount = 0;
  let totalTokens = 0;
  let toolUses = 0;
  let firstAtMs: number | undefined;
  let lastAtMs: number | undefined;
  let sentToParent = false;
  let lastPlannerHadTools = false;
  let sawPlanner = false;
  let lastAssistantText = "";
  let lineIndex = 0;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    lineIndex += 1;
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const createdAt = string(envelope.created_at);
    const ts = createdAt ? Date.parse(createdAt) : Number.NaN;
    if (Number.isFinite(ts)) {
      if (firstAtMs === undefined) firstAtMs = ts;
      lastAtMs = ts;
    }
    const type = string(envelope.type);
    if (type === "PLANNER_RESPONSE") {
      sawPlanner = true;
      const reqUsage = antigravityRequestUsage(envelope);
      if (reqUsage) {
        totalTokens += reqUsage.inputTokens + reqUsage.outputTokens;
      }
      const calls = Array.isArray(envelope.tool_calls)
        ? envelope.tool_calls
        : [];
      toolUses += calls.length;
      lastPlannerHadTools = calls.length > 0;
      for (const rawCall of calls) {
        const call = record(rawCall);
        if (string(call.name) === "send_message") {
          const args = record(call.args);
          const recipient = unquoteJsonString(args.Recipient ?? args.recipient);
          const messageBody = unquoteJsonString(args.Message ?? args.message);
          if (
            !entry.parentNativeId ||
            !recipient ||
            recipient === entry.parentNativeId
          ) {
            sentToParent = true;
          }
          if (messageBody.trim()) {
            lastAssistantText = messageBody.trim();
            responseTexts.push(messageBody.trim());
          }
        }
      }
      const content = string(envelope.content).trim();
      if (content) {
        lastAssistantText = content;
        responseTexts.push(content);
      }
      const adapted = antigravityTranscriptRecord(
        envelope,
        `agy-${lineIndex}`,
      ).map((item): AgentSubagentTranscriptMessage => ({
        ...(reqUsage && item.kind !== "user" ? { requestUsage: reqUsage } : {}),
        id: item.id,
        kind: item.kind,
        role:
          item.kind === "user"
            ? "user"
            : item.kind === "tool"
              ? "tool"
              : "assistant",
        content:
          item.kind === "tool" ? truncateToolResult(item.text) : item.text,
        title: item.title,
        callId: item.callId,
        status: item.status,
      }));
      for (const message of adapted) {
        if (charCount >= maxTranscriptCharacters) break;
        const remaining = maxTranscriptCharacters - charCount;
        const bounded =
          message.content.length > remaining
            ? `${message.content.slice(0, Math.max(0, remaining))}\n\n… conversation truncated`
            : message.content;
        messages.push({ ...message, content: bounded });
        charCount += bounded.length;
      }
    } else if (type === "GENERIC") {
      const content = string(envelope.content);
      if (
        entry.parentNativeId &&
        content.includes(`Message sent to "${entry.parentNativeId}"`)
      ) {
        sentToParent = true;
      }
    }
  }

  const durationMs =
    firstAtMs !== undefined && lastAtMs !== undefined
      ? Math.max(0, lastAtMs - firstAtMs)
      : 0;
  const usage: SubagentUsage | undefined =
    totalTokens > 0 || toolUses > 0
      ? { totalTokens, toolUses, durationMs }
      : entry.usage;

  const completed =
    entry.status === "completed" ||
    sentToParent ||
    (sawPlanner && !lastPlannerHadTools && !isAntigravitySubagentLive(entry));

  return {
    messages,
    responseTexts: [...new Set(responseTexts)],
    usage,
    completed,
    summary: entry.summary || lastAssistantText.slice(0, 240) || undefined,
  };
}

function resolveStatus(
  entry: AntigravitySubagentRecord,
  parsed: ParsedSubagentTranscript,
): AgentSubagentSummary["status"] {
  if (entry.status === "completed" || parsed.completed) return "completed";
  if (entry.status === "failed") return "failed";
  if (isAntigravitySubagentLive(entry)) return "running";
  return "failed";
}

/**
 * Synchronous liveness check for WorkSupervisor reconciliation when no in-process
 * NativeWorkController is active (for example, sandboxed host-child runs or after
 * a worker restart).
 */
export function inspectAntigravitySubagentWork(
  workspacePath: string | undefined,
  sessionId: string,
  taskId: string,
): WorkStatus {
  if (!workspacePath || !sessionId || !taskId) return "unknown";
  let entries: AntigravitySubagentRecord[] | undefined;
  try {
    entries = readAntigravitySubagentManifest(
      resolve(workspacePath, ".foundry", "sessions"),
      sessionId,
    );
  } catch {
    return "unknown";
  }
  const entry = entries?.find((item) => item.taskId === taskId);
  if (!entry) return "unknown";
  if (entry.status === "completed") return "completed";
  if (entry.status === "failed") return "failed";
  if (isAntigravitySubagentLive(entry)) return "running";
  return "unknown";
}

/**
 * Checks whether an Antigravity subagent has finished (either by reporting back
 * to parent or finishing its final planner step) and computes its usage.
 */
export async function inspectAntigravitySubagentState(
  entry: AntigravitySubagentRecord,
  parentTranscript?: string,
): Promise<{
  completed: boolean;
  usage?: SubagentUsage;
  summary?: string;
}> {
  const parsed = await readParsedSubagentTranscript(entry);
  const reportedInParent = Boolean(
    parentTranscript && parentTranscript.includes(`sender=${entry.taskId}`),
  );
  return {
    completed: parsed.completed || reportedInParent,
    usage: parsed.usage,
    summary: parsed.summary,
  };
}

export async function listAntigravitySubagents(
  workspacePath: string,
  sessionId: string,
): Promise<AgentSubagentSummary[] | undefined> {
  const sessionsRoot = resolve(workspacePath, ".foundry", "sessions");
  const entries = readAntigravitySubagentManifest(sessionsRoot, sessionId);
  if (!entries) return undefined;
  const summaries: AgentSubagentSummary[] = [];
  for (const entry of entries) {
    const parsed = await readParsedSubagentTranscript(entry);
    summaries.push({
      sessionId,
      taskId: entry.taskId,
      toolUseId: entry.toolUseId,
      title: entry.title || "Subagent",
      subagentType: entry.subagentType,
      status: resolveStatus(entry, parsed),
      prompt: entry.prompt,
      responseTexts: parsed.responseTexts,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    });
  }
  return summaries;
}

export async function listAntigravitySubagentDigests(
  workspacePath: string,
  sessionId: string,
): Promise<AgentSubagentDigest[] | undefined> {
  const summaries = await listAntigravitySubagents(workspacePath, sessionId);
  if (!summaries) return undefined;
  return summaries.map(({ prompt: _prompt, responseTexts, ...rest }) => ({
    ...rest,
    responseFingerprints: [
      ...new Set(
        responseTexts
          .filter((text) => text.trim() !== "")
          .map(subagentResponseFingerprint),
      ),
    ],
  }));
}

export async function readAntigravitySubagentTranscript(
  workspacePath: string,
  sessionId: string,
  taskId: string,
): Promise<AgentSubagentTranscript | undefined> {
  const sessionsRoot = resolve(workspacePath, ".foundry", "sessions");
  const entries = readAntigravitySubagentManifest(sessionsRoot, sessionId);
  if (!entries) return undefined;
  const entry = entries.find((item) => item.taskId === taskId);
  if (!entry) return undefined;
  const parsed = await readParsedSubagentTranscript(entry);
  const messages = [...parsed.messages];
  if (
    entry.prompt &&
    !messages.some(
      (message) => message.role === "user" && message.content === entry.prompt,
    )
  ) {
    messages.unshift({
      content: entry.prompt,
      id: `${taskId}_prompt`,
      role: "user",
    });
  }
  return {
    sessionId,
    taskId,
    toolUseId: entry.toolUseId,
    title: entry.title || "Subagent",
    subagentType: entry.subagentType,
    status: resolveStatus(entry, parsed),
    prompt: entry.prompt,
    messages,
    ...(parsed.usage ? { usage: parsed.usage } : {}),
  };
}
