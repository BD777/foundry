import type { AgentProjection, AgentSession } from "@bd777/foundry-protocol";
import type { ResolvedAgentDefault } from "../../../api";
import {
  readRuntimeChoice,
  writeRuntimeChoice,
} from "../../../components/conversation/conversation-storage";
import type { ChatOverrideDraft } from "../chat-types";

/** The agent and runtime overrides a chat's composer is set to. */
export interface ChatRuntimeChoice {
  agentId: string;
  override: ChatOverrideDraft;
}

const overrideFields = [
  "antigravityEffort",
  "antigravityPermissionMode",
  "claudeEffort",
  "claudePermissionMode",
  "codexApprovalPolicy",
  "codexReasoningEffort",
  "codexSandboxMode",
  "codexSpeed",
  "model",
] as const satisfies readonly (keyof ChatOverrideDraft)[];

/** String override fields of `source`; empty ones only when `keepEmpty`. */
function pickOverride(source: unknown, keepEmpty: boolean): ChatOverrideDraft {
  const override: Record<string, string> = {};
  if (!source || typeof source !== "object") return override;
  for (const field of overrideFields) {
    const value = (source as Record<string, unknown>)[field];
    if (typeof value === "string" && (keepEmpty || value)) {
      override[field] = value;
    }
  }
  return override as ChatOverrideDraft;
}

/**
 * The composer choice a new chat starts from: the workspace's default agent
 * (DEV-068) as the server resolved it for this person, with the model and
 * effort it sets. Undefined when no agent here runs that account.
 */
export function defaultAgentChoice(
  agents: AgentProjection[],
  resolved: ResolvedAgentDefault | undefined,
): ChatRuntimeChoice | undefined {
  if (!resolved?.profileId) return undefined;
  const agent = agents.find(
    (candidate) =>
      candidate.profileId === resolved.profileId &&
      candidate.provider === resolved.runtime,
  );
  if (
    !agent ||
    (agent.provider === "antigravity" &&
      resolved.accountSource === "first_usable")
  )
    return undefined;
  const override: ChatOverrideDraft = {};
  if (resolved.model) override.model = resolved.model;
  if (resolved.effort) {
    if (resolved.runtime === "claude") {
      override.claudeEffort =
        resolved.effort as ChatOverrideDraft["claudeEffort"];
    } else if (resolved.runtime === "antigravity") {
      override.antigravityEffort = resolved.effort;
    } else {
      override.codexReasoningEffort =
        resolved.effort as ChatOverrideDraft["codexReasoningEffort"];
    }
  }
  return { agentId: agent.id, override };
}

export function readChatRuntimeChoice(
  threadKey: string,
): { choice: ChatRuntimeChoice; updatedAt: number } | undefined {
  const stored = readRuntimeChoice(threadKey);
  const value = stored?.value as Partial<ChatRuntimeChoice> | undefined;
  if (!stored || typeof value?.agentId !== "string" || !value.agentId) {
    return undefined;
  }
  return {
    choice: {
      agentId: value.agentId,
      override: pickOverride(value.override, true),
    },
    updatedAt: stored.updatedAt,
  };
}

export function rememberChatRuntimeChoice(
  threadKey: string,
  choice: ChatRuntimeChoice,
): void {
  writeRuntimeChoice(threadKey, choice);
}

/**
 * What an opened chat's composer restores. A choice stored after the chat's
 * latest message survives a reload; otherwise the runtime that session
 * recorded wins, and the stored choice only fills what it did not record.
 * A chat without a session restores its stored choice, else `fallbackAgentId`.
 */
export function restoredChatRuntime({
  fallbackAgentId,
  latest,
  stored,
}: {
  fallbackAgentId?: string;
  latest?: AgentSession;
  stored?: { choice: ChatRuntimeChoice; updatedAt: number };
}): ChatRuntimeChoice | undefined {
  if (!latest) {
    return (
      stored?.choice ??
      (fallbackAgentId ? { agentId: fallbackAgentId, override: {} } : undefined)
    );
  }
  const sentAt = Date.parse(latest.input?.at ?? latest.startedAt ?? "");
  if (stored && Number.isFinite(sentAt) && stored.updatedAt > sentAt) {
    return stored.choice;
  }
  const storedOverride =
    stored?.choice.agentId === latest.agentId ? stored.choice.override : {};
  return {
    agentId: latest.agentId,
    override: { ...storedOverride, ...pickOverride(latest, false) },
  };
}
