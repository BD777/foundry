import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { WorkspaceFileRead } from "@bd777/foundry-protocol";
import { FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { readWorkspaceFile } from "../../api";
import { cn } from "../../lib/cn";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { LoadingState } from "../ui/loading";
import { FileReadFeedback } from "./file-read-feedback";
import { requestDeviceFile } from "./device-file-request";
import { isInlineImageCandidate } from "./image-preview-model";
import { WorkspaceImagePreview } from "./workspace-image-preview";
import { formatFileSize, TextFileView } from "./workspace-file-view";

/** A file in a workspace, named the way the person reads it. */
export interface WorkspaceFileTarget {
  workspaceId: string;
  path: string;
  label?: string;
}

/** What a workspace read shows at most (the server's limit). */
const workspaceReadLimit = 128 * 1024;

export function fileTargetName(target: WorkspaceFileTarget): string {
  return (
    target.label?.trim() ||
    target.path.split("/").filter(Boolean).pop() ||
    target.path
  );
}

/**
 * A workspace file read from its device and shown by its type: Markdown
 * rendered, images previewed, other text as code. Loading, an offline
 * device and refused reads have their own states.
 */
export function WorkspaceFilePreview({
  target,
  className,
}: {
  target: WorkspaceFileTarget;
  className?: string;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const [file, setFile] = useState<WorkspaceFileRead>();
  const [error, setError] = useState<unknown>();
  const [retrying, setRetrying] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { workspaceId, path } = target;
  useEffect(() => {
    const controller = new AbortController();
    setFile(undefined);
    setError(undefined);
    setRetrying(false);
    requestDeviceFile(
      () =>
        readWorkspaceFile({ path, workspaceId }, { signal: controller.signal }),
      controller.signal,
      () => setRetrying(true),
    )
      .then((read) => {
        if (!controller.signal.aborted) setFile(read);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason);
      });
    return () => controller.abort();
  }, [workspaceId, path, attempt]);

  return (
    <div className={cn("grid min-w-0 content-start gap-3", className)}>
      {error ? (
        <FileReadFeedback
          error={error}
          onRetry={() => setAttempt((value) => value + 1)}
        />
      ) : !file ? (
        <LoadingState
          label={t(
            retrying ? "detail.fileRead.retrying" : "common:states.loading",
          )}
          layout="block"
        />
      ) : isInlineImageCandidate(file.path) ? (
        <WorkspaceImagePreview file={file} />
      ) : file.content.slice(0, 8192).includes("\u0000") ? (
        <Alert size="compact" title={t("detail.fileBinaryDownload")} />
      ) : (
        <article className="min-w-0 wrap-anywhere">
          {file.truncated ? (
            <Alert
              className="mb-4"
              size="compact"
              title={t("detail.fileTruncated", {
                size: formatFileSize(workspaceReadLimit),
              })}
            />
          ) : null}
          <TextFileView content={file.content} path={file.path} />
        </article>
      )}
    </div>
  );
}

/**
 * Where a page opens a workspace file: the Item page shows it in its side
 * panel. Without a provider, a file opens in a dialog.
 */
export type OpenWorkspaceFile = (
  target: WorkspaceFileTarget,
  trigger: HTMLElement,
) => void;

const OpenWorkspaceFileContext = createContext<OpenWorkspaceFile | undefined>(
  undefined,
);

export function WorkspaceFileOpenerProvider({
  open,
  children,
}: {
  open: OpenWorkspaceFile;
  children: ReactNode;
}) {
  return (
    <OpenWorkspaceFileContext.Provider value={open}>
      {children}
    </OpenWorkspaceFileContext.Provider>
  );
}

/** A dialog that previews one workspace file. */
export function WorkspaceFileDialog({
  target,
  onClose,
  returnFocusTo,
}: {
  target: WorkspaceFileTarget;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  return (
    <Dialog
      description={target.label ? target.path : undefined}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      size="preview"
      title={fileTargetName(target)}
    >
      <WorkspaceFilePreview target={target} />
    </Dialog>
  );
}

/**
 * A control that opens a workspace file: in the page's file panel when the
 * page provides one and the control is not in a dialog, else in a dialog. It shows the file's label, with its
 * path as the title.
 */
export function WorkspaceFileButton({
  target,
  chip,
  className,
  children,
}: {
  target: WorkspaceFileTarget;
  chip?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation("conversation");
  const open = useContext(OpenWorkspaceFileContext);
  const [dialog, setDialog] = useState<HTMLElement | null>(null);
  const name = fileTargetName(target);
  return (
    <>
      <Button
        aria-label={t("fileRef.open", { name })}
        className={cn(
          chip
            ? "h-auto max-w-full min-w-0 justify-start rounded-md px-2 py-0.5 font-normal"
            : "font-normal",
          className,
        )}
        onClick={(event) => {
          const trigger = event.currentTarget;
          // The page's panel sits behind a modal: one opened inside a
          // dialog previews in a dialog of its own, on top.
          if (open && !trigger.closest('[role="dialog"]'))
            open(target, trigger);
          else setDialog(trigger);
        }}
        size={chip ? "compact" : "inline"}
        title={target.path}
        variant={chip ? "choice" : "link"}
      >
        <FileText aria-hidden="true" size={chip ? 12 : 13} />
        <span className={chip ? "truncate" : undefined}>
          {children ?? name}
        </span>
      </Button>
      {dialog ? (
        <WorkspaceFileDialog
          onClose={() => setDialog(null)}
          returnFocusTo={dialog}
          target={target}
        />
      ) : null}
    </>
  );
}
