import { isActiveSessionStatus, type RunStatus } from "@bd777/foundry-protocol";

/** Queued, running or blocked: the session still works on its current input. */
export function isSessionLive(session: { status?: RunStatus }): boolean {
  return isActiveSessionStatus(session.status);
}

/**
 * Live and at work. A turn whose agent answered and only waits for its own
 * background work stays open for the session that created it; a person reads
 * it as answered, like any chat whose background work goes on (DEV-433).
 */
export function isSessionWorking(session: {
  status?: RunStatus;
  backgroundWaitSince?: string;
}): boolean {
  return isSessionLive(session) && !session.backgroundWaitSince;
}

export function isTerminalSession(session: { status?: RunStatus }): boolean {
  return (
    session.status === "completed" ||
    session.status === "failed" ||
    session.status === "canceled"
  );
}
