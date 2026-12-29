import {
  contextPatch,
  ContextPatchError,
} from "../../workspace/knowledge/context-patches.js";
import type { ContextPatchCommand } from "@bd777/foundry-protocol";
import {
  knowledgeCommand,
  KnowledgeFileError,
} from "../../workspace/knowledge/files.js";
import type { KnowledgeCommand } from "@bd777/foundry-protocol";
import {
  enqueueAttachmentPreview,
  noteInteractiveImageRead,
} from "../attachment-previews.js";
import { readAttachmentPreviewChunk } from "../../workspace/image-previews.js";
import { fileDownloadErrorCode } from "../../session/files/file-downloads.js";
import { executionHostClient } from "../../execution-host/fleet.js";
import {
  daemonMessageTypes,
  type ProtocolEnvelope,
  subagentDigestView,
  type AgentSubagentSummary,
  type AgentSubagentTranscript,
  type AttachmentReadPayload,
  type AttachmentWritePayload,
  type BackgroundTaskRequestPayload,
  type ListDirectoriesPayload,
  type ListSubagentsPayload,
  type ListWorkspaceTreePayload,
  type WorkspaceArchivePayload,
  type ReadFilePayload,
  type ReadSessionFileDiffPayload,
  type ReadDeviceFilePayload,
  type ReadSessionFilePayload,
  type ReadSubagentTranscriptPayload,
  type ReadNativeHistoryPayload,
  type ManageFilePayload,
  type WriteFilePayload,
} from "@bd777/foundry-protocol";
import { nativeChatHistory } from "../../session/chat/native-chat.js";
import {
  claudeBackgroundTaskLog,
  claudeBackgroundTaskOutput,
  stopClaudeBackgroundTask,
} from "../../session/runner/active-runtimes.js";
import {
  readSessionFile,
  readSessionFileChunk,
  readSessionFileDiff,
} from "../../session/files/session-files.js";
import { readSessionUsage } from "../../session/usage/session-usage.js";
import { duringActivity } from "../../platform/stall-monitor.js";
import {
  listAgentSubagentDigests,
  listAgentSubagents,
  readAgentSubagentTranscript,
} from "../../session/tasks/subagent-transcript.js";
import { sendWebSocket, trySendWebSocket } from "../../transport/transport.js";
import {
  AttachmentError,
  abortAttachmentUpload,
  readAttachmentImageChunk,
  readSessionTempFileChunk,
  readWorkspaceFileChunk,
  writeAttachmentChunk,
} from "../../workspace/workspace-attachments.js";
import {
  knownSessionScratchDirectory,
  otherSessionScratchDirectories,
} from "../../resources/resource-pool.js";
import { readDeviceFile } from "../../session/files/device-files.js";
import { privateAttachmentRoots } from "../../session/private-session.js";
import {
  ArchiveError,
  cancelWorkspaceArchive,
  readWorkspaceArchiveDownload,
  startWorkspaceArchive,
  workspaceArchiveStatus,
} from "../../session/files/workspace-archive.js";
import {
  safeDirectoryListing,
  safeWorkspaceFileRead,
  readWorkspaceFileDownload,
  safeWorkspaceTreeListing,
} from "../../session/files/workspace-files.js";
import {
  WorkspaceFileWriteError,
  writeWorkspaceFileKeptOutOfGit,
  manageWorkspaceFile,
} from "../../session/files/workspace-file-write.js";
import type { DaemonContext } from "../context.js";
import { reply, type DaemonDispatch } from "../dispatch.js";

const attachmentError = (message: string, error: unknown) => ({
  error: message,
  code: error instanceof AttachmentError ? error.code : undefined,
});

/** A session's subagents, whole or as a chat shows them (the digest view). */
export async function subagentList(
  workspacePath: string,
  payload: ListSubagentsPayload,
) {
  return payload.view === subagentDigestView
    ? {
        sessionId: payload.sessionId,
        view: subagentDigestView,
        subagents: await listAgentSubagentDigests(
          workspacePath,
          payload.sessionId,
        ),
      }
    : {
        sessionId: payload.sessionId,
        subagents: await listAgentSubagents(workspacePath, payload.sessionId),
      };
}

/** Files of workspaces and sessions, attachments, and background task logs. */
export function registerFileHandlers(dispatch: DaemonDispatch): void {
  dispatch
    .on(daemonMessageTypes.contextPatch, onContextPatch)
    .on(daemonMessageTypes.knowledgeCommand, onKnowledgeCommand)
    .on(daemonMessageTypes.attachmentWrite, onAttachmentWrite)
    .on(daemonMessageTypes.attachmentRead, onAttachmentRead)
    .on(daemonMessageTypes.readFile, onReadFile)
    .on(daemonMessageTypes.writeFile, onWriteFile)
    .on(daemonMessageTypes.manageFile, onManageFile)
    .on(daemonMessageTypes.readDeviceFile, onReadDeviceFile)
    .on(daemonMessageTypes.readSessionFile, onReadSessionFile)
    .on(daemonMessageTypes.readSessionFileDiff, onReadSessionFileDiff)
    .on(daemonMessageTypes.readBackgroundTaskOutput, onReadBackgroundTaskOutput)
    .on(daemonMessageTypes.stopBackgroundTask, onStopBackgroundTask)
    .on(daemonMessageTypes.readSessionUsage, onReadSessionUsage)
    .on(daemonMessageTypes.readSubagentTranscript, onReadSubagentTranscript)
    .on(daemonMessageTypes.readNativeHistory, onReadNativeHistory)
    .on(daemonMessageTypes.listSubagents, onListSubagents)
    .on(daemonMessageTypes.listDirectories, onListDirectories)
    .on(daemonMessageTypes.listWorkspaceTree, onListWorkspaceTree)
    .on(daemonMessageTypes.workspaceArchive, onWorkspaceArchive);
}

function onAttachmentWrite(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as AttachmentWritePayload;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.attachmentWritten,
    () => {
      const workspacePath = ctx.roster.folderFor(payload.workspaceId);
      if (payload.abort) {
        abortAttachmentUpload(workspacePath, payload.relativePath);
        return { size: 0 };
      }
      const written = writeAttachmentChunk({
        workspacePath,
        relativePath: payload.relativePath,
        offset: payload.offset,
        data: Buffer.from(payload.dataBase64 ?? "", "base64"),
        final: payload.final === true,
      });
      if (payload.final)
        enqueueAttachmentPreview(
          ctx.serverURL,
          written.path,
          payload.workspaceId,
        );
      return written;
    },
    attachmentError,
  );
}

function onAttachmentRead(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  noteInteractiveImageRead();
  const payload = envelope.payload as AttachmentReadPayload;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.attachmentChunkRead,
    async () => {
      const read =
        payload.scope === "workspace"
          ? readWorkspaceFileChunk
          : readAttachmentImageChunk;
      const chunk =
        payload.scope === "session_temp"
          ? readSessionTempFileChunk({
              tempFolder: knownSessionScratchDirectory(payload.sessionId ?? ""),
              otherTempFolders: otherSessionScratchDirectories(
                payload.sessionId ?? "",
              ),
              path: payload.path,
              offset: payload.offset,
              maxBytes: payload.maxBytes,
            })
          : await (payload.scope !== "workspace" && payload.variant
              ? readAttachmentPreviewChunk(
                  {
                    workspacePath: ctx.roster.folderFor(payload.workspaceId),
                    path: payload.path,
                    offset: payload.offset,
                    maxBytes: payload.maxBytes,
                    chunkBytes: payload.chunkBytes,
                    mirrors: () => privateAttachmentRoots(payload.workspaceId),
                  },
                  payload.variant,
                )
              : read({
                  workspacePath: ctx.roster.folderFor(payload.workspaceId),
                  path: payload.path,
                  offset: payload.offset,
                  maxBytes: payload.maxBytes,
                  chunkBytes: payload.chunkBytes,
                  // A private session's attachments and frames are named by
                  // their shared path but kept in its private directory.
                  ...(payload.scope === "workspace"
                    ? {}
                    : {
                        mirrors: () =>
                          privateAttachmentRoots(payload.workspaceId),
                      }),
                }));
      return {
        size: chunk.size,
        ...("realPath" in chunk
          ? { realPath: chunk.realPath, revision: chunk.revision }
          : {}),
        mimeType: chunk.mimeType,
        dataBase64: chunk.data.toString("base64"),
      };
    },
    attachmentError,
  );
}

function onReadFile(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  noteInteractiveImageRead();
  const payload = envelope.payload as ReadFilePayload | undefined;
  if (!payload?.path) {
    console.error("Received read_file without a path payload.");
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.fileRead,
    () =>
      payload.download && payload.archiveId
        ? readWorkspaceArchiveDownload(
            payload.workspaceId,
            payload.archiveId,
            payload.path,
            payload.download,
          )
        : payload.download
          ? readWorkspaceFileDownload(
              ctx.roster.folderFor(payload.workspaceId),
              { ...payload, download: payload.download },
            )
          : safeWorkspaceFileRead(
              ctx.roster.folderFor(payload.workspaceId),
              payload,
            ),
    (message, error) => ({
      workspaceId: payload.workspaceId,
      path: payload.path,
      content: "",
      truncated: false,
      error: message,
      code: payload.download ? fileDownloadErrorCode(error) : undefined,
    }),
  );
}

/** A workspace folder's zip: started, polled or cancelled (workspace_archive). */
function onWorkspaceArchive(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as WorkspaceArchivePayload | undefined;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.workspaceArchived,
    async () => {
      if (!payload?.workspaceId)
        throw new ArchiveError("error", "workspaceId is required");
      switch (payload.op) {
        case "start":
          return startWorkspaceArchive(
            ctx.roster.folderFor(payload.workspaceId),
            payload.workspaceId,
            payload.path ?? "",
          );
        case "status":
          return workspaceArchiveStatus(payload.workspaceId, payload.archiveId);
        case "cancel":
          return cancelWorkspaceArchive(payload.workspaceId, payload.archiveId);
        default:
          throw new ArchiveError("error", "unknown workspace_archive op");
      }
    },
    (message, error) => ({
      workspaceId: payload?.workspaceId ?? "",
      error: message,
      code: error instanceof ArchiveError ? error.code : "error",
    }),
  );
}

/**
 * One text file of a workspace replaced whole (workspace-file-write.ts says
 * what is refused); answered file_written.
 */
function onWriteFile(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = (envelope.payload ?? {}) as Partial<WriteFilePayload>;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.fileWritten,
    () =>
      writeWorkspaceFileKeptOutOfGit(
        ctx.roster.folderFor(payload.workspaceId ?? ""),
        {
          workspaceId: payload.workspaceId ?? "",
          path: payload.path ?? "",
          content: payload.content as string,
          ...(payload.expectedSha256 !== undefined
            ? { expectedSha256: payload.expectedSha256 }
            : {}),
        },
      ),
    (message, error) => ({
      workspaceId: payload.workspaceId ?? "",
      path: payload.path ?? "",
      sha256: "",
      bytes: 0,
      error: message,
      ...(error instanceof WorkspaceFileWriteError ? { code: error.code } : {}),
    }),
  );
}

/** One file of a workspace renamed or deleted; answered file_managed. */
function onManageFile(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = (envelope.payload ?? {}) as Partial<ManageFilePayload>;
  const op = payload.op === "rename" ? "rename" : "delete";
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.fileManaged,
    () =>
      manageWorkspaceFile(ctx.roster.folderFor(payload.workspaceId ?? ""), {
        workspaceId: payload.workspaceId ?? "",
        op: payload.op as ManageFilePayload["op"],
        path: payload.path ?? "",
        ...(payload.toPath !== undefined ? { toPath: payload.toPath } : {}),
        ...(payload.expectedSha256 !== undefined
          ? { expectedSha256: payload.expectedSha256 }
          : {}),
      }),
    (message, error) => ({
      workspaceId: payload.workspaceId ?? "",
      op,
      path: payload.path ?? "",
      error: message,
      ...(error instanceof WorkspaceFileWriteError ? { code: error.code } : {}),
    }),
  );
}

/**
 * A file outside the workspaces, for the device's owner (the server checks
 * who asks); device-files.ts decides what may be shown. Its contents are
 * only ever sent back, never logged.
 */
function onReadDeviceFile(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  noteInteractiveImageRead();
  const payload = (envelope.payload ?? {}) as Partial<ReadDeviceFilePayload>;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.deviceFileRead,
    () => {
      const mode = payload.mode;
      if (
        typeof payload.path !== "string" ||
        (mode !== "stat" && mode !== "read" && mode !== "reveal")
      )
        throw new Error("read_device_file needs a path and a mode");
      return readDeviceFile({
        path: payload.path,
        mode,
        ...(payload.download ? { download: payload.download } : {}),
      });
    },
    (message) => ({
      path: payload.path ?? "",
      kind: "missing",
      error: message,
    }),
  );
}

function onReadSessionFile(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  noteInteractiveImageRead();
  const payload = (envelope.payload ?? {}) as Partial<ReadSessionFilePayload>;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.sessionFileRead,
    () => ({
      ...(payload.download
        ? readSessionFileChunk({
            workspacePath: ctx.roster.folderFor(payload.workspaceId ?? ""),
            sessionId: payload.sessionId ?? "",
            path: payload.path ?? "",
            download: payload.download,
          })
        : readSessionFile({
            workspacePath: ctx.roster.folderFor(payload.workspaceId ?? ""),
            sessionId: payload.sessionId ?? "",
            path: payload.path ?? "",
          })),
    }),
    (message, error) => ({
      sessionId: payload.sessionId ?? "",
      path: payload.path ?? "",
      origin: "tool",
      insideWorkspace: false,
      kind: "missing",
      truncated: false,
      changedSinceRecorded: false,
      error: message,
      code: payload.download ? fileDownloadErrorCode(error) : undefined,
    }),
  );
}

function onReadSessionFileDiff(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  noteInteractiveImageRead();
  const payload = (envelope.payload ??
    {}) as Partial<ReadSessionFileDiffPayload>;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.sessionFileDiffRead,
    async () => ({
      ...(await readSessionFileDiff({
        workspacePath: ctx.roster.folderFor(payload.workspaceId ?? ""),
        sessionId: payload.sessionId ?? "",
        path: payload.path ?? "",
        inputId: payload.inputId || undefined,
      })),
    }),
    (message) => ({
      sessionId: payload.sessionId ?? "",
      path: payload.path ?? "",
      origin: "tool",
      insideWorkspace: false,
      source: "hook",
      beforeLabel: "beforeEdits",
      afterLabel: "afterEdits",
      mayIncludeOtherEdits: false,
      changedSince: false,
      truncated: false,
      binary: false,
      tooLarge: false,
      error: message,
    }),
  );
}

// The request names a task, never a path: the device reads the log it
// recorded for that task of that session. A reader that follows a running
// task's log is told when it grows (backgroundTaskOutputChanged) and
// continues from `after`.
function onReadBackgroundTaskOutput(
  envelope: ProtocolEnvelope,
  ctx: DaemonContext,
) {
  const payload = (envelope.payload ??
    {}) as Partial<BackgroundTaskRequestPayload>;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.backgroundTaskOutputRead,
    () => {
      const sessionId = payload.sessionId ?? "";
      const taskId = payload.taskId ?? "";
      const output = claudeBackgroundTaskOutput({
        workspacePath: ctx.roster.folderFor(payload.workspaceId ?? ""),
        sessionId,
        taskId,
        after: payload.after,
      });
      const following =
        payload.follow === true &&
        output.kind !== "binary" &&
        ctx.outputFollowers.follow(sessionId, taskId, output.bytes, () =>
          claudeBackgroundTaskLog(sessionId, taskId),
        );
      return { ...output, ...(following ? { following } : {}) };
    },
    (message) => ({
      sessionId: payload.sessionId ?? "",
      taskId: payload.taskId ?? "",
      content: "",
      truncated: false,
      bytes: 0,
      kind: "missing",
      error: message,
    }),
  );
}

function onStopBackgroundTask(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = (envelope.payload ??
    {}) as Partial<BackgroundTaskRequestPayload>;
  const sessionId = payload.sessionId?.trim() ?? "";
  const taskId = payload.taskId?.trim() ?? "";
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.backgroundTaskStopped,
    async () => {
      const host = executionHostClient();
      if (host) await host.stopBackground(sessionId, taskId);
      else await stopClaudeBackgroundTask(sessionId, taskId);
      return { sessionId, taskId };
    },
    (message) => ({ sessionId, taskId, error: message }),
  );
}

function onReadSessionUsage(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  void duringActivity("session usage", () =>
    readSessionUsage(envelope.payload),
  ).then((value) =>
    trySendWebSocket(
      ctx.socket,
      daemonMessageTypes.sessionUsageRead,
      value,
      envelope.id,
    ),
  );
}

function onReadSubagentTranscript(
  envelope: ProtocolEnvelope,
  ctx: DaemonContext,
) {
  const payload = envelope.payload as ReadSubagentTranscriptPayload | undefined;
  const failed = (error: string) =>
    ({
      sessionId: payload?.sessionId ?? "",
      taskId: payload?.taskId ?? "",
      title: "Subagent",
      toolUseId: "",
      status: "failed",
      messages: [],
      error,
    }) satisfies AgentSubagentTranscript & { error: string };
  if (!payload?.workspaceId || !payload.sessionId || !payload.taskId) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.subagentTranscriptRead,
      failed("workspaceId, sessionId, and taskId are required"),
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.subagentTranscriptRead,
    () =>
      readAgentSubagentTranscript(
        ctx.roster.folderFor(payload.workspaceId),
        payload.sessionId,
        payload.taskId,
      ),
    failed,
  );
}

function onReadNativeHistory(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as ReadNativeHistoryPayload | undefined;
  const failed = (error: string) => ({ transcript: [], before: 0, error });
  if (
    !payload?.workspaceId ||
    !payload.nativeSessionId ||
    (payload.provider !== "codex" && payload.provider !== "claude")
  ) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.nativeHistoryRead,
      failed("workspaceId, provider and nativeSessionId are required"),
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.nativeHistoryRead,
    () =>
      nativeChatHistory(
        ctx.roster.folderFor(payload.workspaceId),
        payload.provider,
        payload.nativeSessionId,
        payload.before,
      ),
    failed,
  );
}

function onListSubagents(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as ListSubagentsPayload | undefined;
  const failed = (error: string) => ({
    sessionId: payload?.sessionId ?? "",
    subagents: [] as AgentSubagentSummary[],
    error,
  });
  if (!payload?.workspaceId || !payload.sessionId) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.subagentsListed,
      failed("workspaceId and sessionId are required"),
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.subagentsListed,
    () => subagentList(ctx.roster.folderFor(payload.workspaceId), payload),
    failed,
  );
}

function onListDirectories(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as ListDirectoriesPayload | undefined;
  if (!payload?.path) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.directoriesListed,
      {
        path: "",
        directories: [],
        error: "list_directories requires path",
      },
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.directoriesListed,
    () => ({
      path: payload.path,
      directories: safeDirectoryListing(payload.path),
    }),
    (message) => ({ path: payload.path, directories: [], error: message }),
  );
}

function onListWorkspaceTree(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as ListWorkspaceTreePayload | undefined;
  const failed = (error: string) => ({
    entries: [],
    error,
    path: payload?.path ?? "",
    workspaceId: payload?.workspaceId ?? "",
  });
  if (!payload?.workspaceId) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.workspaceTreeListed,
      failed("list_workspace_tree requires workspaceId"),
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.workspaceTreeListed,
    () => ({
      entries: safeWorkspaceTreeListing(
        ctx.roster.folderFor(payload.workspaceId),
        payload.path,
      ),
      path: payload.path ?? "",
      workspaceId: payload.workspaceId,
    }),
    failed,
  );
}

function onKnowledgeCommand(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as KnowledgeCommand;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.knowledgeResult,
    () => knowledgeCommand(ctx.roster.folderFor(payload.workspaceId), payload),
    (message, error) => ({
      error: message,
      code:
        error instanceof KnowledgeFileError ? error.code : "knowledge_io_error",
    }),
  );
}

function onContextPatch(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as ContextPatchCommand;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.contextPatched,
    () => contextPatch(ctx.roster.folderFor(payload.workspaceId), payload),
    (message, error) => ({
      error: message,
      code:
        error instanceof ContextPatchError
          ? error.code
          : "context_patch_io_error",
    }),
  );
}
