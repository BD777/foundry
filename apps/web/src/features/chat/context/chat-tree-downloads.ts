import type { TOptions } from "i18next";
import { i18n } from "../../../i18n";
import {
  ApiError,
  cancelWorkspaceArchive,
  createArchiveDownloadLink,
  createSessionFileDownloadLink,
  createWorkspaceFileDownloadLink,
  getWorkspaceArchive,
  isAbortError,
  startNativeDownload,
  startWorkspaceArchive,
  type DownloadLink,
  type WorkspaceArchive,
} from "../../../api";
import { toast } from "../../../components/ui/toast";
import {
  deviceFileErrorMessage,
  requestDeviceFile,
} from "../../../components/workspace/device-file-request";
import { formatBytes } from "../../../lib/format";

/**
 * The most one linked download or zip can be, and the most files in a zip:
 * the Worker's limits (workspace-archive.ts), for the messages.
 */
export const downloadLimitBytes = 2 * 1024 * 1024 * 1024;
export const zipLimitFiles = 20_000;

const pollIntervalMs = 800;
/** A toast is redrawn at most this often while a zip is counted. */
const redrawIntervalMs = 250;
/** Work in progress stays until it ends or is cancelled. */
const untilDone = Number.POSITIVE_INFINITY;

const running = new Map<string, AbortController>();

type TreeKey =
  | "cancel"
  | "done"
  | "failed"
  | "preparing"
  | "preparingFile"
  | "retry"
  | "retrying"
  | "started"
  | "tooLarge"
  | "zipBusy"
  | "zipFailed"
  | "zipMissing"
  | "zipNoSpace"
  | "zipProgress"
  | "zipProgressOf"
  | "zipTooMany"
  | "zipping";

const t = (key: TreeKey, options?: TOptions) =>
  i18n.t(`chat:contextCard.tree.${key}`, options);

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop();

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const done = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

class ArchiveRefused extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined, message: string) {
    super(message);
    this.code = code;
  }
}

/** Why a download or zip failed, in words the person can act on. */
export function downloadFailure(error: unknown): string {
  const code =
    error instanceof ArchiveRefused
      ? error.code
      : error instanceof ApiError
        ? error.code
        : undefined;
  if (code === "too_large" || code === "file_too_large")
    return t("tooLarge", {
      limit: formatBytes(downloadLimitBytes, { gb: true }),
    });
  if (code === "too_many_files" || code === "archive_too_many_files")
    return t("zipTooMany", { limit: zipLimitFiles.toLocaleString() });
  if (code === "no_space" || code === "archive_no_space")
    return t("zipNoSpace");
  if (code === "busy" || code === "archive_busy") return t("zipBusy");
  if (code === "not_found" || code === "file_missing") return t("zipMissing");
  if (error instanceof ArchiveRefused) return error.message;
  return deviceFileErrorMessage(error);
}

let attempts = 0;

/**
 * One download with a toast, one at a time per `key`: its title and progress
 * while the device prepares it, then a note that the browser has it. While it
 * runs the toast offers Cancel, its close button cancels too and it cannot be
 * swiped away, so no zip is left running unseen. A failure shows its reason
 * with Retry.
 */
async function withDownloadToast(
  key: string,
  names: { title: string; done: string; failed: string },
  run: (
    signal: AbortSignal,
    show: (patch: { title?: string; description?: string }) => void,
  ) => Promise<DownloadLink>,
  onCancel?: () => void,
): Promise<void> {
  if (running.has(key)) return;
  const controller = new AbortController();
  running.set(key, controller);
  // A new id per attempt: a toast's own action dismisses it when it returns.
  const id = `download:${key}:${++attempts}`;
  const cancel = () => {
    controller.abort();
    onCancel?.();
  };
  toast({
    action: { label: t("cancel"), onClick: cancel },
    description: t("preparing"),
    dismissible: false,
    duration: untilDone,
    id,
    onClose: cancel,
    title: names.title,
  });
  let lastDrawn = 0;
  const show = (patch: { title?: string; description?: string }) => {
    const now = Date.now();
    if (patch.title === undefined && now - lastDrawn < redrawIntervalMs) return;
    lastDrawn = now;
    toast.update(id, patch);
  };
  try {
    const link = await run(controller.signal, show);
    controller.signal.throwIfAborted();
    startNativeDownload(link);
    toast({
      description: t("started", { size: formatBytes(link.size) }),
      duration: 6000,
      id,
      title: names.done,
      tone: "success",
    });
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      toast.dismiss(id);
      return;
    }
    toast({
      action: {
        label: t("retry"),
        onClick: () => {
          setTimeout(
            () => void withDownloadToast(key, names, run, onCancel),
            0,
          );
        },
      },
      description: downloadFailure(error),
      id,
      title: names.failed,
      tone: "error",
    });
  } finally {
    running.delete(key);
  }
}

/** One file of a chat's session, read through the session's ledger. */
export function downloadSessionFile(file: {
  path: string;
  sessionId: string;
}): void {
  const name = baseName(file.path) ?? "download";
  void withDownloadToast(
    `file:${file.sessionId}:${file.path}`,
    {
      done: t("done", { name }),
      failed: t("failed", { name }),
      title: t("preparingFile", { name }),
    },
    (signal, show) =>
      requestDeviceFile(
        () => createSessionFileDownloadLink(file, { signal }),
        signal,
        () => show({ description: t("retrying") }),
      ),
  );
}

/** One file of a workspace, by its path in the workspace. */
export function downloadWorkspaceFile(file: {
  workspaceId: string;
  path: string;
}): void {
  const name = baseName(file.path) ?? "download";
  void withDownloadToast(
    `workspace-file:${file.workspaceId}:${file.path}`,
    {
      done: t("done", { name }),
      failed: t("failed", { name }),
      title: t("preparingFile", { name }),
    },
    (signal, show) =>
      requestDeviceFile(
        () => createWorkspaceFileDownloadLink(file, { signal }),
        signal,
        () => show({ description: t("retrying") }),
      ),
  );
}

function zipProgress(archive: WorkspaceArchive): string {
  const files = archive.files.toLocaleString();
  const bytes = formatBytes(archive.bytes);
  return archive.totalFiles
    ? t("zipProgressOf", {
        bytes,
        files,
        totalBytes: formatBytes(archive.totalBytes ?? 0),
        totalFiles: archive.totalFiles.toLocaleString(),
      })
    : t("zipProgress", { bytes, files });
}

/**
 * A folder of a workspace as one zip. The device builds it (progress: files
 * and bytes read), then the browser's own download manager fetches the
 * finished file from a one-use link, so the page never holds it. Cancelling
 * stops the device's work and removes its temporary file.
 */
export function downloadWorkspaceFolder(folder: {
  workspaceId: string;
  /** Relative to the workspace. */
  path: string;
}): void {
  const name = baseName(folder.path) ?? "workspace";
  const { workspaceId } = folder;
  let archiveId: string | undefined;
  let handedOff = false;
  const removeArchive = () => {
    if (archiveId)
      void cancelWorkspaceArchive({ archiveId, workspaceId }).catch(() => {});
  };
  void withDownloadToast(
    `zip:${workspaceId}:${folder.path}`,
    {
      done: t("done", { name: `${name}.zip` }),
      failed: t("failed", { name: `${name}.zip` }),
      title: t("zipping", { name }),
    },
    async (signal, show) => {
      handedOff = false;
      let archive: WorkspaceArchive = await requestDeviceFile(
        () =>
          startWorkspaceArchive({ path: folder.path, workspaceId }, { signal }),
        signal,
      );
      archiveId = archive.archiveId;
      try {
        while (archive.state === "running") {
          show({ description: zipProgress(archive) });
          await sleep(pollIntervalMs, signal);
          archive = await getWorkspaceArchive(
            { archiveId: archive.archiveId, workspaceId },
            { signal },
          );
        }
        if (archive.state !== "ready")
          throw new ArchiveRefused(
            archive.code,
            archive.error ?? t("zipFailed"),
          );
        const ready = archive;
        const link = await requestDeviceFile(
          () =>
            createArchiveDownloadLink(
              { archiveId: ready.archiveId, workspaceId },
              { signal },
            ),
          signal,
          () => show({ description: t("retrying") }),
        );
        handedOff = true;
        return link;
      } finally {
        // Until the browser has the link the zip is only ours to remove;
        // afterwards the device keeps it for the download, then expires it.
        if (!handedOff) removeArchive();
      }
    },
    removeArchive,
  );
}
