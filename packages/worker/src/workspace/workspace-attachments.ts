// Attachment files of a workspace live on its device. The server relays them
// over the daemon channel in chunks and never touches the device's disk; this
// module owns the bytes and the only paths it will read or write.

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
  fsyncSync,
  chmodSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  insidePath,
  isInside,
  realpathThroughMissing,
  within,
} from "../platform/paths.js";

/** A refusal the server maps to an HTTP status; `code` is part of the wire. */
export class AttachmentError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "too_large"
      | "unsupported"
      | "changed"
      | "invalid_path"
      | "out_of_order"
      | "no_temp_folder"
      | "other_session_temp"
      | "outside_temp",
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

/** Chunks stay well below the daemon channel's 2 MiB message limit. */
export const attachmentChunkBytes = 1024 * 1024;

// Small image reads complete promptly even when sharing a slow uplink with
// skill scans and transcript snapshots. Uploads and arbitrary files keep 1 MiB.
export const attachmentImageChunkBytes = 64 * 1024;

const imageSignatures: {
  mimeType: string;
  matches: (head: Buffer) => boolean;
}[] = [
  {
    mimeType: "image/png",
    matches: (h) =>
      h
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mimeType: "image/jpeg",
    matches: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  },
  {
    mimeType: "image/gif",
    matches: (h) =>
      h.subarray(0, 6).toString("latin1") === "GIF87a" ||
      h.subarray(0, 6).toString("latin1") === "GIF89a",
  },
  {
    mimeType: "image/webp",
    matches: (h) =>
      h.subarray(0, 4).toString("latin1") === "RIFF" &&
      h.subarray(8, 12).toString("latin1") === "WEBP",
  },
];

/** The workspace's shared attachments: uploads and sessions' tool frames. */
export function workspaceAttachmentsRoot(workspacePath: string): string {
  return resolve(workspacePath, ".foundry", "attachments");
}

const attachmentsRoot = workspaceAttachmentsRoot;

/**
 * A file named by its path in the workspace's shared attachments, kept
 * under the same relative name in one of `mirrors` instead (a private
 * session's attachments, private-session.ts).
 */
export function mirroredAttachment(
  workspacePath: string,
  path: string,
  mirrors: readonly string[],
): string | undefined {
  if (mirrors.length === 0) return undefined;
  const rel = insidePath(
    realpathThroughMissing(attachmentsRoot(workspacePath)),
    realpathThroughMissing(path),
  );
  if (!rel) return undefined;
  for (const mirror of mirrors) {
    const candidate = resolve(mirror, rel);
    if (!existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (isInside(realpathSync(mirror), real)) return real;
  }
  return undefined;
}

/**
 * Appends one chunk of an upload. The first chunk (offset 0) starts a fresh
 * part file; the final chunk publishes it under `relativePath` atomically.
 */
export function writeAttachmentChunk(input: {
  workspacePath: string;
  relativePath: string;
  offset: number;
  data: Buffer;
  final: boolean;
}): { path: string; size: number } {
  const root = attachmentsRoot(input.workspacePath);
  const target = resolve(root, input.relativePath);
  if (!isInside(root, target) || input.relativePath.includes("\0")) {
    throw new AttachmentError(
      "invalid_path",
      "attachment path is outside the workspace attachments",
    );
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  // The directory itself must not lead outside through a link.
  const realRoot = realpathSync(root);
  const realDirectory = realpathSync(dirname(target));
  if (!within(realRoot, realDirectory)) {
    throw new AttachmentError(
      "invalid_path",
      "attachment path is outside the workspace attachments",
    );
  }
  const part = `${target}.part`;
  if (input.offset === 0) rmSync(part, { force: true });
  const fd = openSync(part, input.offset === 0 ? "wx" : "r+", 0o600);
  try {
    const stat = fstatSync(fd);
    const size = stat.size;
    const revision = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (size !== input.offset) {
      throw new AttachmentError(
        "out_of_order",
        `attachment chunk at ${input.offset} does not follow ${size} bytes`,
      );
    }
    writeSync(fd, input.data, 0, input.data.length, input.offset);
    if (input.final) fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(part, { force: true });
    throw error;
  }
  closeSync(fd);
  const written = input.offset + input.data.length;
  if (!input.final) return { path: target, size: written };
  renameSync(part, target);
  chmodSync(target, 0o600);
  return { path: target, size: written };
}

/** Drops an upload that will not be finished. */
export function abortAttachmentUpload(
  workspacePath: string,
  relativePath: string,
): void {
  const root = attachmentsRoot(workspacePath);
  const target = resolve(root, relativePath);
  if (!isInside(root, target)) return;
  rmSync(`${target}.part`, { force: true });
  // A dropped batch's own folder (<date>/<batch>/name) goes once empty; a
  // date folder other uploads share stays.
  const folder = dirname(target);
  if (relative(root, folder).split(sep).length < 2) return;
  try {
    rmdirSync(folder);
  } catch {
    // Not empty: other files of the batch are still there.
  }
}

/**
 * Reads one chunk of an image attachment. Only regular files under the
 * workspace's attachments, after resolving links, and only images qualify.
 */
export function readAttachmentImageChunk(input: {
  workspacePath: string;
  path: string;
  offset: number;
  maxBytes: number;
  chunkBytes?: number;
  /** Where a file missing from the shared attachments may be kept instead. */
  mirrors?: () => readonly string[];
}): {
  size: number;
  mimeType: string;
  data: Buffer;
  realPath: string;
  revision: string;
} {
  const root = attachmentsRoot(input.workspacePath);
  if (!isAbsolute(input.path)) {
    throw new AttachmentError("invalid_path", "image path must be absolute");
  }
  // Both sides resolve links (a home that is a link, a link inside the
  // attachments) before comparing; a missing file resolves through its
  // nearest existing folder, so "outside" and "deleted" stay apart.
  if (
    !isInside(realpathThroughMissing(root), realpathThroughMissing(input.path))
  ) {
    throw new AttachmentError(
      "invalid_path",
      "image is outside the workspace's attachments",
    );
  }
  const path = existsSync(input.path)
    ? input.path
    : input.mirrors &&
      mirroredAttachment(input.workspacePath, input.path, input.mirrors());
  if (!path) {
    throw new AttachmentError("not_found", "image not found");
  }
  const target = realpathSync(path);
  if (!statSync(target).isFile()) {
    throw new AttachmentError("not_found", "image not found");
  }
  const chunk = readFileChunk(
    target,
    input.offset,
    input.maxBytes,
    "image",
    input.chunkBytes,
  );
  if (!chunk.mimeType)
    throw new AttachmentError("unsupported", "not a supported image");
  return { ...chunk, mimeType: chunk.mimeType, realPath: target };
}

/**
 * Reads one chunk of a file in the session's own temp folder (DEV-281), the
 * scratch directory its TMPDIR names, which lies outside its workspace.
 * Another session's temp folder is refused by name; so is anything outside
 * both.
 */
export function readSessionTempFileChunk(input: {
  tempFolder: string | undefined;
  otherTempFolders: string[];
  path: string;
  offset: number;
  maxBytes: number;
}): { size: number; mimeType?: string; data: Buffer; revision: string } {
  if (!input.tempFolder)
    throw new AttachmentError(
      "no_temp_folder",
      "the session has no temp folder yet",
    );
  if (!isAbsolute(input.path))
    throw new AttachmentError("invalid_path", "path must be absolute");
  const target = realpathThroughMissing(input.path);
  if (
    input.otherTempFolders.some((folder) =>
      isInside(realpathThroughMissing(folder), target),
    )
  )
    throw new AttachmentError(
      "other_session_temp",
      "another session's temp folder",
    );
  try {
    return readWorkspaceFileChunk({
      workspacePath: input.tempFolder,
      path: input.path,
      offset: input.offset,
      maxBytes: input.maxBytes,
    });
  } catch (error) {
    if (error instanceof AttachmentError && error.code === "invalid_path")
      throw new AttachmentError(
        "outside_temp",
        "outside the session's temp folder",
      );
    throw error;
  }
}

/**
 * Reads one chunk of any regular file inside the workspace, after
 * resolving links: a file one session hands another as an attachment. An
 * image says its type; other files carry none.
 */
export function readWorkspaceFileChunk(input: {
  workspacePath: string;
  path: string;
  offset: number;
  maxBytes: number;
}): { size: number; mimeType?: string; data: Buffer; revision: string } {
  if (!isAbsolute(input.path) || !existsSync(input.path)) {
    throw new AttachmentError("not_found", "file not found");
  }
  const target = realpathSync(input.path);
  if (!isInside(realpathSync(input.workspacePath), target)) {
    throw new AttachmentError("invalid_path", "file is outside the workspace");
  }
  if (!statSync(target).isFile()) {
    throw new AttachmentError("not_found", "not a file");
  }
  return readFileChunk(target, input.offset, input.maxBytes, "file");
}

function readFileChunk(
  target: string,
  offset: number,
  maxBytes: number,
  noun: string,
  requestedChunkBytes?: number,
): { size: number; mimeType?: string; data: Buffer; revision: string } {
  if (
    requestedChunkBytes !== undefined &&
    (!Number.isSafeInteger(requestedChunkBytes) || requestedChunkBytes < 1024)
  )
    throw new AttachmentError("invalid_path", "invalid image chunk size");
  const fd = openSync(target, "r");
  try {
    const stat = fstatSync(fd);
    const size = stat.size;
    const revision = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (size > maxBytes)
      throw new AttachmentError("too_large", `${noun} is too large`);
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, head.length, 0);
    const mimeType = imageSignatures.find((item) =>
      item.matches(head),
    )?.mimeType;
    const length = Math.max(
      0,
      Math.min(
        noun === "image"
          ? Math.min(
              requestedChunkBytes ?? attachmentImageChunkBytes,
              attachmentImageChunkBytes,
            )
          : attachmentChunkBytes,
        size - offset,
      ),
    );
    const data = Buffer.alloc(length);
    readSync(fd, data, 0, length, offset);
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      throw new AttachmentError("changed", "file changed during read");
    return { size, mimeType, data, revision };
  } finally {
    closeSync(fd);
  }
}
