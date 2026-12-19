import {
  daemonMessageTypes,
  type SessionPurgePayload,
  type SessionPurgeResultPayload,
} from "@bd777/foundry-protocol";
import { resolve } from "node:path";
import {
  executionHostClient,
  type ExecutionHostFleet,
} from "../../execution-host/fleet.js";
import {
  cancelActiveSession,
  takeQueuedSessionCancel,
} from "../../session/session-control.js";
import {
  purgeSessionFiles,
  rememberPurgedSession,
  sharedAttachmentPath,
  SessionPurgeError,
} from "../../session/session-purge.js";
import { sessionWork } from "../../session-work/supervisor.js";
import { readOnlySessionDirectory } from "../../session/read-only-workspace-session.js";
import { forgetImagePreviewsUnder } from "../../workspace/image-previews.js";
import { readRegistry } from "../../workspace/workspaces.js";
import { chatUploads } from "../chat-uploads.js";
import type { DaemonContext } from "../context.js";
import { reply, type DaemonDispatch } from "../dispatch.js";

/** How long a purge waits for the session's running input to stop. */
export const sessionPurgeStopWaitMs = 20_000;

/**
 * session_purge: the Server deleted a person's private chat. Its running
 * input is stopped first, then everything it left on the device goes
 * (session-purge.ts). The answer names no path or title.
 */
export function registerSessionPurgeHandlers(dispatch: DaemonDispatch): void {
  dispatch.on(daemonMessageTypes.sessionPurge, (envelope, ctx) => {
    const payload = envelope.payload as SessionPurgePayload | undefined;
    const sessionId =
      typeof payload?.sessionId === "string" ? payload.sessionId : "";
    return reply(
      ctx,
      envelope,
      daemonMessageTypes.sessionPurgeResult,
      async (): Promise<SessionPurgeResultPayload> => ({
        sessionId,
        purged: true,
        removed: await purgeSession(ctx, payload),
      }),
      (_message, error): SessionPurgeResultPayload => ({
        sessionId,
        purged: false,
        removed: 0,
        error: purgeFailure(error),
      }),
    );
  });
}

/** The execution host's part in stopping a session (fleet.ts). */
export type PurgeHost = Pick<ExecutionHostFleet, "cancel" | "dropHeld">;

export async function purgeSession(
  ctx: Pick<DaemonContext, "sessionExecutions" | "roster" | "serverURL">,
  payload: SessionPurgePayload | undefined,
  stopWaitMs = sessionPurgeStopWaitMs,
  host: PurgeHost | undefined = executionHostClient(),
): Promise<number> {
  const sessionId = payload?.sessionId ?? "";
  const workspaceId = payload?.workspaceId ?? "";
  const safe = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(id);
  if (!safe(sessionId) || !safe(workspaceId))
    throw new SessionPurgeError("Invalid session or workspace id.");
  const attachments = Array.isArray(payload?.attachments)
    ? payload.attachments.filter((name) => typeof name === "string")
    : [];
  // From here on a late run or steer of it is refused (sessions.ts).
  rememberPurgedSession(sessionId);
  await stopSession(ctx, sessionId, stopWaitMs, host);
  const workspacePath = workspaceFolder(ctx, workspaceId);
  return purgeSessionFiles(
    { sessionId, workspaceId, workspacePath, attachments },
    {
      forget: (id) => {
        // The image previews it showed, cached in memory by their paths.
        forgetImagePreviewsUnder(readOnlySessionDirectory(workspaceId, id));
        if (workspacePath) {
          forgetImagePreviewsUnder(
            resolve(workspacePath, ".foundry", "attachments", "frames", id),
          );
          for (const name of attachments) {
            const file = sharedAttachmentPath(workspacePath, name);
            if (file) forgetImagePreviewsUnder(file);
          }
        }
        return (
          sessionWork().forgetSession(id) +
          forgetChatUpload(ctx.serverURL, workspaceId, id)
        );
      },
    },
  );
}

/**
 * Stops the session's running input, asking again while it still runs (a
 * queued input starts later), up to `waitMs`; a session still running then
 * fails the purge, which the Server asks for again. Turns held for a newer
 * runner during a Worker update never started: they are dropped unsent.
 */
async function stopSession(
  ctx: Pick<DaemonContext, "sessionExecutions">,
  sessionId: string,
  waitMs: number,
  host: PurgeHost | undefined,
): Promise<void> {
  host?.dropHeld(sessionId);
  const running = () =>
    ctx.sessionExecutions.activeSessionIds().includes(sessionId);
  const deadline = Date.now() + waitMs;
  let askedAt = 0;
  while (running()) {
    if (Date.now() >= deadline)
      throw new SessionPurgeError(
        "The session is still running on this device; its files are removed when the purge is asked for again.",
      );
    if (Date.now() - askedAt >= 2_000) {
      askedAt = Date.now();
      try {
        await (host ? host.cancel(sessionId) : cancelActiveSession(sessionId));
      } catch (error) {
        console.warn(
          `Could not stop session ${sessionId} before purging it: ${error instanceof Error ? error.name : "error"}`,
        );
      }
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  // A cancel parked for an input that never started here has nothing to stop.
  takeQueuedSessionCancel(sessionId);
}

/** The workspace's folder, served or still in the registry; else none. */
function workspaceFolder(
  ctx: Pick<DaemonContext, "roster">,
  workspaceId: string,
): string | undefined {
  try {
    return ctx.roster.pathFor(workspaceId);
  } catch {
    return readRegistry().find((entry) => entry.id === workspaceId)?.path;
  }
}

function forgetChatUpload(
  serverURL: string,
  workspaceId: string,
  sessionId: string,
): number {
  if (!serverURL) return 0;
  const uploads = chatUploads(serverURL, workspaceId);
  const forgotten =
    Number(uploads.uploaded.delete(sessionId)) +
    Number(uploads.refused.delete(sessionId)) +
    Number(uploads.nativeArchiveStates.delete(sessionId));
  if (forgotten > 0) uploads.save();
  return forgotten;
}

/** A failure as the Server may show it: no path, title or content. */
function purgeFailure(error: unknown): string {
  if (error instanceof SessionPurgeError) return error.message;
  const code = (error as NodeJS.ErrnoException)?.code;
  return `Could not remove the session's files on this device${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}.`;
}
