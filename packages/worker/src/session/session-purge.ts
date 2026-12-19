// What a person's Done on a private chat removes from the device
// (session_purge): the session's private directory, which holds its
// runtime's home, records, temporary files, credential copies and
// attachments (read-only-workspace-session.ts), and whatever else of it the
// worker keeps by its id. Every step is idempotent, so a purge interrupted by
// a crash is simply asked for again; a session already gone removes nothing.

import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ExecutionStore,
  identifier,
} from "../candidate-store/execution-storage.js";
import { realpathThroughMissing, within } from "../platform/paths.js";
import { foundryStatePath } from "../platform/state-root.js";
import { removeSessionScratch } from "../resources/resource-pool.js";
import { sessionToolsRoot } from "../skills/managed-tools.js";
import { removeSkillSnapshotTree } from "../skills/skill-snapshot-permissions.js";
import { forgetNativeLogHeadersUnder } from "./chat/native-chat.js";
import { removeEmptyBatchFolders } from "./private-session.js";
import { readOnlySessionDirectory } from "./read-only-workspace-session.js";
import { sessionTimers } from "./tasks/session-timers.js";
import { verificationDirectory } from "./verification-session.js";

export interface SessionPurgeTarget {
  sessionId: string;
  workspaceId: string;
  /** The workspace's folder on this device; absent when it left the device. */
  workspacePath?: string;
  /**
   * Files of the session left in the workspace's shared attachments,
   * relative to them with `/` separators (SessionPurgePayload.attachments).
   */
  attachments?: readonly string[];
}

export interface SessionPurgeOptions {
  store?: ExecutionStore;
  /** Forgets the session's records kept elsewhere; returns how many. */
  forget?: (sessionId: string) => number;
}

/** A refusal whose message names no path or title. */
export class SessionPurgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionPurgeError";
  }
}

/**
 * Removes everything of the session on this device and returns how many
 * paths and records went. Its processes must have ended first.
 */
export function purgeSessionFiles(
  target: SessionPurgeTarget,
  options: SessionPurgeOptions = {},
): number {
  let sessionId: string;
  let workspaceId: string;
  try {
    sessionId = identifier(target.sessionId);
    workspaceId = identifier(target.workspaceId);
  } catch {
    throw new SessionPurgeError("Invalid session or workspace id.");
  }
  const store = options.store ?? new ExecutionStore();
  const privateDirectory = readOnlySessionDirectory(
    workspaceId,
    sessionId,
    store,
  );
  let removed = 0;
  removed += forgetNativeLogHeadersUnder(privateDirectory);
  removed += options.forget?.(sessionId) ?? 0;
  if (sessionTimers.forget(sessionId)) removed++;
  removed += removeSessionScratch(sessionId);
  removed += removeEntry(dirname(privateDirectory), sessionId);
  removed += removeEntry(
    dirname(verificationDirectory(workspaceId, sessionId, store)),
    sessionId,
  );
  removed += removeEntry(sessionToolsRoot(), sessionId);
  removed += removeEntry(foundryStatePath("session-bin"), sessionId);
  const workspace = target.workspacePath;
  if (workspace) {
    removed += removeEntry(
      resolve(workspace, ".foundry", "sessions"),
      sessionId,
    );
    removed += removeEntry(
      resolve(workspace, ".foundry", "attachments", "frames"),
      sessionId,
    );
    for (const name of target.attachments ?? []) {
      const file = sharedAttachmentPath(workspace, name);
      if (file === undefined) continue;
      const stat = lstatSync(file, { throwIfNoEntry: false });
      // A folder is shared by other uploads; only the session's files go.
      if (!stat || stat.isDirectory()) continue;
      unlinkSync(file);
      removed++;
      removeEmptyBatchFolders(sharedAttachmentsRoot(workspace), dirname(file));
    }
  }
  return removed;
}

function sharedAttachmentsRoot(workspacePath: string): string {
  return realpathThroughMissing(
    resolve(workspacePath, ".foundry", "attachments"),
  );
}

/**
 * Where the shared attachment `name` (relative, `/` separators) is, its
 * folder resolved through links and its last step not: undefined for a
 * name that is absolute, steps outside, or whose folder a link takes
 * outside the workspace's shared attachments.
 */
export function sharedAttachmentPath(
  workspacePath: string,
  name: unknown,
): string | undefined {
  if (typeof name !== "string" || name.length > 4096) return undefined;
  const steps = name.split("/");
  if (
    steps.some(
      (step) =>
        step === "" ||
        step === "." ||
        step === ".." ||
        step.includes("\\") ||
        step.includes("\0"),
    )
  )
    return undefined;
  const root = sharedAttachmentsRoot(workspacePath);
  const target = resolve(root, ...steps);
  const folder = realpathThroughMissing(dirname(target));
  if (!within(root, folder)) return undefined;
  return join(folder, basename(target));
}

/**
 * Session ids purged lately: a run or steer for one that arrives after its
 * purge (sent before it, delayed) is refused rather than recreating what
 * the purge removed. The Server never runs a purged session again, so a
 * bounded memory of recent ones is enough.
 */
const purgedSessions = new Map<string, number>();
const purgedMemoryMs = 12 * 60 * 60_000;
const purgedMemoryMax = 4096;

export function rememberPurgedSession(
  sessionId: string,
  now = Date.now(),
): void {
  purgedSessions.delete(sessionId);
  purgedSessions.set(sessionId, now);
  for (const [id, at] of purgedSessions) {
    if (purgedSessions.size <= purgedMemoryMax && now - at < purgedMemoryMs)
      break;
    purgedSessions.delete(id);
  }
}

export function wasPurged(sessionId: string, now = Date.now()): boolean {
  const at = purgedSessions.get(sessionId);
  if (at === undefined) return false;
  if (now - at < purgedMemoryMs) return true;
  purgedSessions.delete(sessionId);
  return false;
}

export const purgedSessionRefusal =
  "This chat was deleted with Done; it cannot run on this device again.";

/**
 * Removes the entry `name` of the folder `root`, wherever links the person
 * made put that folder: a link at the entry itself is removed, never what
 * it points at, and the removal of a folder follows no link inside it.
 */
function removeEntry(root: string, name: string): number {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    throw error;
  }
  const entry = join(realRoot, name);
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (stat.isDirectory()) removeSkillSnapshotTree(entry);
  else unlinkSync(entry);
  return 1;
}
