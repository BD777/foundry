import type { WorkStatus } from "@bd777/foundry-protocol";
import { nativeWorkInfo, type NativeWorkTask } from "./types.js";

export interface AntigravitySubagentWorkInput {
  taskId: string;
  title: string;
  startedAt: string;
  status: WorkStatus;
  endedAt?: string;
}

export interface AntigravityWorkContext {
  sessionId: string;
  version: string;
}

export function antigravitySubagentWork(
  task: AntigravitySubagentWorkInput,
  context: AntigravityWorkContext,
): NativeWorkTask {
  return {
    id: task.taskId,
    kind: "agent",
    title: task.title.slice(0, 250),
    native: nativeWorkInfo(
      "antigravity",
      context.version,
      context.sessionId,
      task.taskId,
      "Antigravity subagent lifecycle",
    ),
    observation: {
      status: task.status,
      at: task.endedAt ?? new Date().toISOString(),
      startedAt: task.startedAt,
      ...(task.endedAt ? { endedAt: task.endedAt } : {}),
    },
  };
}
