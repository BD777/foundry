import { useEffect, useState } from "react";
import type {
  AgentSubagentTranscript,
  SessionFileRead,
  WorkspaceFileRead,
} from "@bd777/foundry-protocol";
import {
  Bot,
  ChevronLeft,
  Clock,
  Download,
  ExternalLink,
  FileDiff,
  FileText,
  FolderArchive,
  FolderClosed,
  Monitor,
  Repeat,
  ScreenShare,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { readWorkspaceFile } from "../../../api";
import { Alert } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { IconBox } from "../../../components/ui/icon-box";
import { cn } from "../../../lib/cn";
import {
  DetailFeedback,
  DetailMessage,
  detailAction,
} from "./chat-detail-parts";
import { fileIconForName } from "../../../components/ui/file-tree";
import { subagentUsageSummary } from "../../../components/conversation/turn-usage";
import { ChatMessageList } from "../../../components/conversation/chat-message-list";
import { chatMessagesForSubagentTranscript } from "../thread/chat-transcript-model";
import type { ChatContextSelection } from "../chat-types";
import { BackgroundKindIcon } from "../context/chat-context-background";
import { ChangeDetail } from "./chat-detail-change";
import { isSessionChange } from "../context/chat-context-model";
import { BackgroundTaskDetail } from "./chat-detail-background";
import { FileDetail, SessionFileView } from "./chat-detail-files";
import { TimerDetail } from "./chat-detail-timer";
import { ScreenDetail } from "./chat-detail-screen";
import type { ParsedImageTag } from "../../../components/conversation/conversation-types";
import {
  unopenableLink,
  WorkspaceDirectoryBrowser,
  type WorkspaceTreeSelection,
} from "../../../components/workspace/workspace-directory-browser";
import {
  ChatFileDownloadButton,
  ChatFileDownloadStatus,
  useChatFileDownload,
} from "./chat-file-download";
import { DeviceFileDetail } from "./chat-device-file";
import { FileReadFeedback } from "../../../components/workspace/file-read-feedback";
import { requestDeviceFile } from "../../../components/workspace/device-file-request";
import {
  downloadWorkspaceFile,
  downloadWorkspaceFolder,
} from "../context/chat-tree-downloads";
import { i18n } from "../../../i18n";
import { LoadingState } from "../../../components/ui/loading";

function panelKindLabel(
  selection: ChatContextSelection,
  browsedFileName?: string,
): string {
  if (browsedFileName) {
    return i18n.t("chat:detail.kind.workspaceFile");
  }
  if (selection.kind === "subagent") {
    return i18n.t("chat:detail.kind.subagent");
  }
  if (selection.kind === "timer") {
    return i18n.t("chat:detail.kind.timer");
  }
  if (selection.kind === "background-task") {
    return i18n.t("chat:detail.kind.background");
  }
  if (selection.kind === "web") {
    return i18n.t("chat:detail.kind.web");
  }
  if (selection.kind === "source" || selection.kind === "workspace-path") {
    return i18n.t("chat:detail.kind.source");
  }
  if (selection.kind === "device-file") {
    return i18n.t("chat:detail.kind.deviceFile");
  }
  if (selection.kind === "screen") {
    return i18n.t("chat:detail.kind.screen");
  }
  return selection.kind === "session-file" && isSessionChange(selection)
    ? i18n.t("chat:detail.kind.change")
    : i18n.t("chat:detail.kind.file");
}

function PanelKindIcon({
  browsedFileName,
  selection,
}: {
  browsedFileName?: string;
  selection: ChatContextSelection;
}) {
  if (browsedFileName) {
    return fileIconForName(browsedFileName, 17);
  }
  if (selection.kind === "subagent") {
    return <Bot aria-hidden="true" size={17} />;
  }
  if (selection.kind === "timer") {
    return selection.task.recurring ? (
      <Repeat aria-hidden="true" size={17} />
    ) : (
      <Clock aria-hidden="true" size={17} />
    );
  }
  if (selection.kind === "background-task") {
    return <BackgroundKindIcon kind={selection.task.kind} size={17} />;
  }
  if (selection.kind === "web") {
    return <Monitor aria-hidden="true" size={17} />;
  }
  if (selection.kind === "source" || selection.kind === "workspace-path") {
    return <FolderClosed aria-hidden="true" size={17} />;
  }
  if (selection.kind === "device-file") {
    return fileIconForName(selection.label, 17);
  }
  if (selection.kind === "screen") {
    return <ScreenShare aria-hidden="true" size={17} />;
  }
  if (selection.kind === "session-file") {
    if (isSessionChange(selection)) {
      return <FileDiff aria-hidden="true" size={17} />;
    }
    return fileIconForName(selection.label ?? selection.path, 17);
  }
  return <FileText aria-hidden="true" size={17} />;
}

function SubagentDetail({
  onImagePreview,
  transcript,
}: {
  onImagePreview?: (image: ParsedImageTag) => void;
  transcript: AgentSubagentTranscript;
}) {
  const { t } = useTranslation("chat");
  const statusLabel = t(`contextCard.subagentStatus.${transcript.status}`);
  const statusTone =
    transcript.status === "failed"
      ? "error"
      : transcript.status === "completed"
        ? "success"
        : "info";
  const statusSummary = transcript.usage
    ? `${statusLabel} · ${t("detail.subagentUsage", {
        usage: subagentUsageSummary(transcript.usage),
      })}`
    : statusLabel;
  if (!transcript.messages?.length) {
    return (
      <div
        className={cn(
          "w-full min-w-0 pt-6 pb-[54px]",
          "px-[clamp(20px,5cqi,34px)] @max-[460px]/fdy-chat-detail:px-4 max-sidebar:px-5",
        )}
      >
        <Alert
          className="mb-5"
          size="compact"
          title={statusSummary}
          tone={statusTone}
        />
        <DetailMessage>{t("detail.subagentEmpty")}</DetailMessage>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "w-full min-w-0 pt-6 pb-[54px]",
        "px-[clamp(20px,5cqi,34px)] @max-[460px]/fdy-chat-detail:px-4 max-sidebar:px-5",
      )}
    >
      <Alert
        className="mb-5"
        size="compact"
        title={statusSummary}
        tone={statusTone}
      />
      <ChatMessageList
        className="m-0 w-full max-w-full min-w-0"
        messages={chatMessagesForSubagentTranscript(transcript)}
        onImagePreview={onImagePreview}
      />
    </div>
  );
}

/** Where a workspace path's browser starts, and the file it opens first. */
function workspacePathView(selection: ChatContextSelection):
  | {
      folder: string;
      caption: string;
      /** The folder's name, the panel's heading while it is listed. */
      name: string;
      file?: { name: string; path: string };
    }
  | undefined {
  if (selection.kind !== "workspace-path") return undefined;
  if (selection.directory)
    return {
      folder: selection.path,
      caption: selection.detail,
      name: selection.label,
    };
  const parent = (path: string) => path.split("/").slice(0, -1).join("/");
  const caption = parent(selection.detail);
  return {
    folder: parent(selection.path),
    caption,
    name: caption.split("/").pop() || caption,
    file: { name: selection.label, path: selection.path },
  };
}

function WebDetail({ url }: { url: string }) {
  const { t } = useTranslation("chat");
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="flex min-h-[38px] items-center gap-2.5 border-b border-line bg-control-ghost-hover px-3 py-[7px] text-2xs text-ink-faint">
        <span className="flex-1 truncate">{url}</span>
        <a
          className="inline-flex flex-none items-center gap-[5px] font-[650] text-ink-muted"
          href={url}
          rel="noreferrer"
          target="_blank"
        >
          <ExternalLink aria-hidden="true" size={14} />
          {t("detail.openInNewWindow")}
        </a>
      </div>
      <iframe
        className="min-h-0 w-full flex-1 border-0 bg-panel"
        referrerPolicy="no-referrer"
        sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts"
        src={url}
        title={t("detail.webPreviewTitle", { url })}
      />
    </div>
  );
}

export function ChatDetailPanel({
  canControl = false,
  error,
  file,
  loading,
  onClose,
  onRetry,
  retrying = false,
  onImagePreview,
  selection,
  transcript,
}: {
  /** The viewer may act on the session (members): stop background work. */
  canControl?: boolean;
  error?: unknown;
  file?: SessionFileRead;
  loading: boolean;
  onClose: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  onImagePreview?: (image: ParsedImageTag) => void;
  selection: ChatContextSelection;
  transcript?: AgentSubagentTranscript;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const pathView = workspacePathView(selection);
  const [browsedFile, setBrowsedFile] = useState<
    WorkspaceTreeSelection | undefined
  >(() => pathView?.file);
  const [browsedFileRead, setBrowsedFileRead] = useState<WorkspaceFileRead>();
  const [browsedFileLoading, setBrowsedFileLoading] = useState(false);
  const [browsedFileError, setBrowsedFileError] = useState<unknown>();
  const [browseAttempt, setBrowseAttempt] = useState(0);
  const [browseRetrying, setBrowseRetrying] = useState(false);

  useEffect(() => {
    // A named file opens at once; back leads to its folder.
    setBrowsedFile(workspacePathView(selection)?.file);
    setBrowsedFileRead(undefined);
    setBrowsedFileError(undefined);
  }, [selection]);

  useEffect(() => {
    if (!browsedFile || !selection.workspaceId || unopenableLink(browsedFile)) {
      setBrowsedFileRead(undefined);
      setBrowsedFileLoading(false);
      return undefined;
    }
    const workspaceId = selection.workspaceId;
    const controller = new AbortController();
    setBrowsedFileLoading(true);
    setBrowseRetrying(false);
    setBrowsedFileRead(undefined);
    setBrowsedFileError(undefined);
    requestDeviceFile(
      () =>
        readWorkspaceFile(
          {
            path: browsedFile.path,
            workspaceId,
          },
          { signal: controller.signal },
        ),
      controller.signal,
      () => setBrowseRetrying(true),
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setBrowsedFileRead(res);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setBrowsedFileError(err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setBrowsedFileLoading(false);
        }
      });
    return () => controller.abort();
  }, [browsedFile, selection.workspaceId, browseAttempt]);

  // The file shown, downloaded from the title bar.
  const download = useChatFileDownload(
    browsedFile
      ? browsedFileRead
        ? { path: browsedFile.path, workspaceId: selection.workspaceId }
        : undefined
      : selection.kind === "session-file" && file && file.kind !== "missing"
        ? { path: selection.path, sessionId: selection.sessionId }
        : undefined,
  );

  return (
    <aside
      className="@container/fdy-chat-detail flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-panel"
      aria-label={t("detail.label")}
    >
      <header className="flex min-h-[66px] items-center gap-[11px] border-b border-line py-2.5 pr-3.5 pl-[18px] @max-[460px]/fdy-chat-detail:min-h-[58px] @max-[460px]/fdy-chat-detail:pl-3">
        {browsedFile ? (
          <Button
            aria-label={t("detail.backToDirectory")}
            className={cn(detailAction, "mr-1 hover:text-ink")}
            onClick={() => setBrowsedFile(undefined)}
            size="icon"
            title={t("detail.backToDirectory")}
            variant="ghost"
          >
            <ChevronLeft size={16} />
          </Button>
        ) : null}
        <IconBox className="size-8 rounded-lg" size="row" tone="muted">
          <PanelKindIcon
            browsedFileName={browsedFile?.name}
            selection={selection}
          />
        </IconBox>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <em className="truncate text-2xs font-[650] text-ink-faint not-italic">
            {panelKindLabel(selection, browsedFile?.name)}
          </em>
          <strong className="truncate text-md font-[680] text-ink">
            {browsedFile?.name ?? pathView?.name ?? selection.label}
          </strong>
        </span>
        {download.available ? (
          <ChatFileDownloadButton state={download} />
        ) : null}
        <Button
          aria-label={t("detail.close")}
          className={detailAction}
          onClick={onClose}
          size="icon"
          variant="ghost"
        >
          <X size={17} />
        </Button>
      </header>

      <div className="min-h-0 w-full min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
        {selection.kind === "source" || pathView ? (
          browsedFile ? (
            unopenableLink(browsedFile) ? (
              <DetailFeedback>
                <Alert
                  size="compact"
                  title={t(
                    browsedFile.link === "missing"
                      ? "directory.linkNotice.missingTitle"
                      : "directory.linkNotice.outsideTitle",
                  )}
                  tone={browsedFile.link === "missing" ? "warning" : "info"}
                >
                  {t(
                    browsedFile.link === "missing"
                      ? "directory.linkNotice.missingBody"
                      : "directory.linkNotice.outsideBody",
                    { name: browsedFile.name },
                  )}
                </Alert>
              </DetailFeedback>
            ) : browsedFileLoading ? (
              <LoadingState
                label={t(
                  browseRetrying
                    ? "detail.fileRead.retrying"
                    : "common:states.loading",
                )}
                layout="block"
              />
            ) : browsedFileError ? (
              <DetailFeedback>
                <FileReadFeedback
                  error={browsedFileError}
                  onRetry={() => setBrowseAttempt((value) => value + 1)}
                />
              </DetailFeedback>
            ) : browsedFileRead ? (
              <>
                <ChatFileDownloadStatus state={download} />
                <FileDetail file={browsedFileRead} />
              </>
            ) : null
          ) : (
            <WorkspaceDirectoryBrowser
              actions={(entry) => {
                const workspaceId = selection.workspaceId;
                if (!workspaceId || unopenableLink(entry)) return [];
                return entry.isDirectory
                  ? [
                      {
                        icon: <FolderArchive aria-hidden="true" size={14} />,
                        key: "download-zip",
                        label: t("contextCard.tree.downloadZip"),
                        onSelect: () =>
                          downloadWorkspaceFolder({
                            path: entry.path,
                            workspaceId,
                          }),
                      },
                    ]
                  : [
                      {
                        icon: <Download aria-hidden="true" size={14} />,
                        key: "download",
                        label: t("contextCard.tree.download"),
                        onSelect: () =>
                          downloadWorkspaceFile({
                            path: entry.path,
                            workspaceId,
                          }),
                      },
                    ];
              }}
              onSelectFile={(selected) => setBrowsedFile(selected)}
              rootPath={
                selection.kind === "source"
                  ? selection.target
                  : pathView?.caption
              }
              startPath={pathView?.folder}
              workspaceId={selection.workspaceId ?? ""}
            />
          )
        ) : loading ? (
          <LoadingState
            label={t(
              retrying ? "detail.fileRead.retrying" : "common:states.loading",
            )}
            layout="block"
          />
        ) : error ? (
          <DetailFeedback>
            <FileReadFeedback error={error} onRetry={onRetry} />
          </DetailFeedback>
        ) : selection.kind === "web" ? (
          <WebDetail url={selection.target} />
        ) : selection.kind === "device-file" ? (
          <DeviceFileDetail item={selection} key={selection.id} />
        ) : selection.kind === "screen" ? (
          <ScreenDetail
            item={selection}
            onClose={onClose}
            onImagePreview={onImagePreview}
          />
        ) : selection.kind === "timer" ? (
          <TimerDetail item={selection} />
        ) : selection.kind === "background-task" ? (
          <BackgroundTaskDetail canControl={canControl} item={selection} />
        ) : selection.kind === "subagent" && transcript ? (
          <SubagentDetail
            onImagePreview={onImagePreview}
            transcript={transcript}
          />
        ) : selection.kind === "session-file" && file ? (
          <>
            <ChatFileDownloadStatus state={download} />
            {isSessionChange(selection) ? (
              <ChangeDetail
                file={file}
                item={selection}
                key={`${selection.id}\u0000${selection.diffTurnId ?? ""}`}
                onRetry={onRetry}
              />
            ) : (
              <SessionFileView file={file} item={selection} onRetry={onRetry} />
            )}
          </>
        ) : null}
      </div>
    </aside>
  );
}
