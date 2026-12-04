import { resolve } from "node:path";
import {
  subagentResponseFingerprint,
  type AgentSubagentDigest,
  type AgentSubagentSummary,
  type AgentSubagentTranscript,
} from "@bd777/foundry-protocol";
import { isInside } from "../../platform/paths.js";
import { allSessionRuntimeRunners } from "../runner/runtime-registry.js";

function assertValidSessionId(workspacePath: string, sessionId: string): void {
  const sessionsRoot = resolve(workspacePath, ".foundry", "sessions");
  if (
    !sessionId.trim() ||
    !isInside(sessionsRoot, resolve(sessionsRoot, sessionId))
  ) {
    throw new Error("invalid subagent transcript target");
  }
}

export async function listAgentSubagents(
  workspacePath: string,
  sessionId: string,
): Promise<AgentSubagentSummary[]> {
  assertValidSessionId(workspacePath, sessionId);
  const subagents: AgentSubagentSummary[] = [];
  let foundAnySource = false;
  for (const runner of allSessionRuntimeRunners()) {
    if (!runner.supportsSubagents || !runner.listSubagents) continue;
    const entries = await runner.listSubagents(workspacePath, sessionId);
    if (entries !== undefined) {
      foundAnySource = true;
      subagents.push(...entries);
    }
  }
  if (!foundAnySource) {
    throw new Error("subagent transcript is unavailable");
  }
  return subagents;
}

/**
 * The session's subagents as a chat lists them (agentSubagentDigest of
 * listAgentSubagents).
 */
export async function listAgentSubagentDigests(
  workspacePath: string,
  sessionId: string,
): Promise<AgentSubagentDigest[]> {
  assertValidSessionId(workspacePath, sessionId);
  const digests: AgentSubagentDigest[] = [];
  let foundAnySource = false;
  for (const runner of allSessionRuntimeRunners()) {
    if (!runner.supportsSubagents || !runner.listSubagentDigests) continue;
    const entries = await runner.listSubagentDigests(workspacePath, sessionId);
    if (entries !== undefined) {
      foundAnySource = true;
      digests.push(...entries);
    }
  }
  if (!foundAnySource) {
    throw new Error("subagent transcript is unavailable");
  }
  return digests;
}

/** The subagent as a chat lists it: answers as fingerprints, no prompt. */
export function agentSubagentDigest({
  prompt: _prompt,
  responseTexts,
  ...subagent
}: AgentSubagentSummary): AgentSubagentDigest {
  const fingerprints = responseTexts
    .filter((text) => text.trim() !== "")
    .map(subagentResponseFingerprint);
  return {
    ...subagent,
    responseFingerprints: [...new Set(fingerprints)],
  };
}

export async function readAgentSubagentTranscript(
  workspacePath: string,
  sessionId: string,
  taskId: string,
): Promise<AgentSubagentTranscript> {
  if (!taskId.trim()) {
    throw new Error("invalid subagent transcript target");
  }
  assertValidSessionId(workspacePath, sessionId);
  let foundAnySource = false;
  for (const runner of allSessionRuntimeRunners()) {
    if (!runner.supportsSubagents || !runner.readSubagentTranscript) continue;
    const transcript = await runner.readSubagentTranscript(
      workspacePath,
      sessionId,
      taskId,
    );
    if (transcript) return transcript;
    if (
      runner.listSubagentDigests &&
      (await runner.listSubagentDigests(workspacePath, sessionId)) !== undefined
    ) {
      foundAnySource = true;
    }
  }
  throw new Error(
    foundAnySource
      ? "subagent task was not found"
      : "subagent transcript is unavailable",
  );
}
