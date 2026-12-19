// A person's private chat (`session.private`): it runs as a read-only
// workspace session (read-only-workspace-session.ts) whose every file lives
// in its private directory beside the workspace's other execution state, so
// the person's Done removes all of it by removing that directory
// (session-purge.ts). Its attachments are kept there too, under the same
// relative names they have in the workspace's shared `.foundry/attachments`:
// the server keeps naming them by their shared path, and the device finds
// them in the private directory.

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { AgentSession, ChatAttachment } from "@bd777/foundry-protocol";
import {
  ExecutionStore,
  identifier,
} from "../candidate-store/execution-storage.js";
import {
  insidePath,
  isInside,
  realpathThroughMissing,
} from "../platform/paths.js";

/**
 * Inside a private session's sandbox: its private attachments directory,
 * where its tool frames are written (tool-frames.ts).
 */
export const privateAttachmentsEnv = "FOUNDRY_PRIVATE_ATTACHMENTS_ROOT";

export function isPrivateSession(
  session: Pick<AgentSession, "private">,
): boolean {
  return session.private === true;
}

/** Where a workspace's read-only and private sessions keep their state. */
export function readOnlySessionsRoot(
  workspaceId: string,
  store = new ExecutionStore(),
): string {
  return resolve(
    store.executionRoot,
    identifier(workspaceId),
    "read-only-sessions",
  );
}

/** A private session's attachments: uploads it was sent and its frames. */
export function privateAttachmentsDirectory(
  workspaceId: string,
  sessionId: string,
  store = new ExecutionStore(),
): string {
  return resolve(
    readOnlySessionsRoot(workspaceId, store),
    identifier(sessionId),
    "attachments",
  );
}

/** The attachments directories of the workspace's private sessions. */
export function privateAttachmentRoots(
  workspaceId: string,
  store = new ExecutionStore(),
): string[] {
  let root: string;
  let names: string[];
  try {
    root = readOnlySessionsRoot(workspaceId, store);
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^[a-zA-Z0-9_-]{1,128}$/.test(name))
    .map((name) => join(root, name, "attachments"))
    .filter((path) => {
      try {
        const stat = lstatSync(path);
        return stat.isDirectory() && !stat.isSymbolicLink();
      } catch {
        return false;
      }
    });
}

/**
 * Moves the files of `attachments` that lie in the workspace's shared
 * attachments into the session's private directory and names them there.
 * An upload reaches the device before its message names a session, so it
 * lands in the shared folder first; this takes it out. A file already moved
 * (an input sent again) is named where it is now. Anything else (a file
 * outside the shared attachments, a link) is left as it is.
 */
export function adoptPrivateAttachments(
  attachments: readonly ChatAttachment[],
  workspacePath: string,
  privateRoot: string,
): ChatAttachment[] {
  if (attachments.length === 0) return [];
  const shared = realpathThroughMissing(
    resolve(workspacePath, ".foundry", "attachments"),
  );
  mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
  return attachments.map((attachment) => {
    if (!attachment.path || !isAbsolute(attachment.path)) return attachment;
    let source: string;
    try {
      source = join(
        realpathThroughMissing(dirname(attachment.path)),
        basename(attachment.path),
      );
    } catch {
      return attachment;
    }
    const rel = insidePath(shared, source);
    if (!rel) return attachment;
    const target = resolve(privateRoot, rel);
    if (!isInside(privateRoot, target)) return attachment;
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      moveFile(source, target);
      removeEmptyBatchFolders(shared, dirname(source));
    }
    return existsSync(target) ? { ...attachment, path: target } : attachment;
  });
}

function moveFile(source: string, target: string): void {
  try {
    renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileSync(source, target);
    unlinkSync(source);
  }
}

/**
 * A batch's own folder (`<date>/<batch>/`) goes once empty; a date folder
 * other uploads share stays, so an upload starting in it is not disturbed.
 */
export function removeEmptyBatchFolders(root: string, folder: string): void {
  let current = folder;
  while (
    isInside(root, current) &&
    relative(root, current).split(sep).length >= 2
  ) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}
