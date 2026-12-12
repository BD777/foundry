import { isNativeRuntimeId } from "../harness/runtimes/index.js";
import { getSessionRuntimeRunner } from "../session/runner/runtime-registry.js";
import { cancelActiveSession } from "../session/session-control.js";
import { sessionWork } from "../session-work/supervisor.js";

const scheduledRuns = new Map<string, string>();
export function trackScheduledWork(sessionId: string, workId?: string) {
  if (workId) scheduledRuns.set(sessionId, workId);
  return () => {
    if (scheduledRuns.get(sessionId) === workId)
      scheduledRuns.delete(sessionId);
  };
}
export async function startSessionWork(
  serverURL: string,
  version?: string,
): Promise<void> {
  const supervisor = sessionWork();
  const nativeWorkFor = (source?: string) =>
    isNativeRuntimeId(source)
      ? getSessionRuntimeRunner(source).nativeWork
      : undefined;
  supervisor.configureRuntime({
    canStop(sessionId, sourceId, source) {
      return nativeWorkFor(source)?.canStop?.(sessionId, sourceId) === true;
    },
    inspect(sessionId, sourceId, source, kind, workspacePath) {
      return (
        nativeWorkFor(source)?.inspect(
          sessionId,
          sourceId,
          kind,
          workspacePath,
        ) ?? "unknown"
      );
    },
    async stop(sessionId, sourceId, source) {
      const adapter = nativeWorkFor(source);
      if (!adapter?.stop)
        throw new Error("Native task controller is unavailable");
      await adapter.stop(sessionId, sourceId);
    },
    async stopScheduledRun(sessionId, workId, executionSessionId) {
      const execution = executionSessionId || sessionId;
      if (execution === sessionId && scheduledRuns.get(sessionId) !== workId)
        throw new Error(
          "The running scheduled turn identity could not be verified",
        );
      await cancelActiveSession(execution);
    },
    async stopChild(sessionId) {
      await cancelActiveSession(sessionId);
    },
  });
  await supervisor.start(serverURL, version);
}
