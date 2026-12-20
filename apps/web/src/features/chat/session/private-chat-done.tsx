import { useCallback, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ChatDoneResult } from "@bd777/foundry-protocol";
import { ApiError, finishPrivateChat } from "../../../api";
import { Alert } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Dialog } from "../../../components/ui/dialog";
import type { ToastTone } from "../../../components/ui/toast";
import { serverErrorText } from "../../../lib/errors";
import { liveStore, sessionPurges } from "../../../live";
import type { ChatSurfaceProps } from "../chat-surface-types";
import type { ChatSessionThread } from "../chat-types";
import type { ChatFeatureEvent } from "../use-chat-feature";
import { isPrivateThread } from "./private-chat";

/** The private chat a Done asks about. */
export interface PrivateChatDoneTarget {
  chatId: string;
  /** The session the server deletes: the chat's latest. */
  sessionId: string;
  title: string;
  /** It still works: the server stops it first. */
  running: boolean;
  returnFocusTo?: HTMLElement | null;
}

/**
 * The person's Done on a private chat: a confirmation that it is deleted for
 * good, then the server's delete. `onDeleted` leaves the chat and forgets it;
 * a toast says whether its device still has to remove its files.
 */
export function usePrivateChatDone({
  notify,
  onDeleted,
  workspaceId,
}: {
  notify: (message: string, tone?: ToastTone) => Promise<void> | void;
  onDeleted: (
    target: PrivateChatDoneTarget,
    result: ChatDoneResult,
  ) => Promise<void>;
  workspaceId: string;
}): {
  request: (target: PrivateChatDoneTarget) => void;
  dialog: ReactNode;
} {
  const { t } = useTranslation("chat");
  const [target, setTarget] = useState<PrivateChatDoneTarget>();
  const request = useCallback(
    (next: PrivateChatDoneTarget) => setTarget(next),
    [],
  );
  const confirm = async (chat: PrivateChatDoneTarget) => {
    const result = await finishPrivateChat(chat.sessionId || chat.chatId).catch(
      (reason: unknown): ChatDoneResult => {
        // Already gone (an earlier Done whose answer was lost, another tab):
        // the same end as a delete.
        if (reason instanceof ApiError && reason.status === 404)
          return { sessionId: chat.sessionId, devicePending: false };
        throw reason;
      },
    );
    setTarget(undefined);
    await onDeleted(chat, result);
    if (result.devicePending)
      void liveStore.refresh(sessionPurges, { workspaceId });
    await notify(
      result.devicePending
        ? t("privateChat.deletedDevicePending")
        : t("privateChat.deleted"),
      "success",
    );
  };
  return {
    request,
    dialog: target ? (
      <PrivateChatDoneDialog
        key={target.chatId}
        onClose={() => setTarget(undefined)}
        onConfirm={() => confirm(target)}
        target={target}
      />
    ) : null,
  };
}

/**
 * A chat's private-chat actions: the open one's header mark and Done, the
 * rows' Done, and the dialog. A deleted chat is left (`forget`), then its
 * sessions are dropped from the shell's data.
 */
export function usePrivateChatActions({
  canFinish,
  emit,
  forget,
  notify,
  running,
  selectedThread,
  threads,
  title,
  workspaceId,
}: {
  /** The person may end private chats here (a member, not embedded). */
  canFinish: boolean;
  emit: (event: ChatFeatureEvent) => Promise<void>;
  forget: (chatIds: string[]) => Promise<void>;
  notify: (message: string, tone?: ToastTone) => Promise<void> | void;
  /** The open chat still works. */
  running: boolean;
  selectedThread?: ChatSessionThread;
  threads: readonly ChatSessionThread[];
  /** The open chat's title as the list shows it. */
  title: string;
  workspaceId: string;
}): Pick<ChatSurfaceProps, "privateChat" | "onFinishPrivateChat"> & {
  dialog: ReactNode;
} {
  const done = usePrivateChatDone({
    notify,
    workspaceId,
    onDeleted: async (target, result) => {
      await forget([target.chatId]);
      const thread = threads.find((item) => item.id === target.chatId);
      await emit({
        type: "sessions.deleted",
        workspaceId,
        sessionIds: [
          ...new Set([
            target.sessionId,
            result.sessionId,
            ...(thread?.sessions.map((session) => session.id) ?? []),
          ]),
        ],
      });
    },
  });
  const open =
    selectedThread && isPrivateThread(selectedThread.sessions)
      ? selectedThread
      : undefined;
  return {
    dialog: done.dialog,
    privateChat: open
      ? {
          onDone: canFinish
            ? () =>
                done.request({
                  chatId: open.id,
                  sessionId: open.sessions.at(-1)?.id ?? open.id,
                  title,
                  running,
                })
            : undefined,
        }
      : undefined,
    onFinishPrivateChat: canFinish
      ? (chat, returnFocusTo) =>
          done.request({
            chatId: chat.id,
            sessionId: chat.foundrySessionId,
            title: chat.title,
            running: Boolean(chat.archiveBlocked),
            returnFocusTo,
          })
      : undefined,
  };
}

function PrivateChatDoneDialog({
  onClose,
  onConfirm,
  target,
}: {
  onClose: () => void;
  onConfirm: () => Promise<void>;
  target: PrivateChatDoneTarget;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const commit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm();
    } catch (reason) {
      setError(serverErrorText(reason));
      setBusy(false);
    }
  };
  return (
    <Dialog
      busy={busy}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <Button
            disabled={busy}
            onClick={onClose}
            ref={cancelRef}
            variant="ghost"
          >
            {t("common:actions.cancel")}
          </Button>
          <Button busy={busy} onClick={() => void commit()} variant="danger">
            {busy ? t("privateChat.busy") : t("privateChat.confirm")}
          </Button>
        </div>
      }
      initialFocus={cancelRef}
      layout="compact"
      onClose={onClose}
      returnFocusTo={
        target.returnFocusTo?.isConnected ? target.returnFocusTo : undefined
      }
      title={t("privateChat.confirmTitle")}
    >
      <div className="grid min-w-0 gap-3">
        <p className="text-sm leading-normal wrap-anywhere text-ink">
          {t("privateChat.confirmBody", { title: target.title })}
        </p>
        {target.running ? (
          <Alert
            size="compact"
            title={t("privateChat.confirmRunning")}
            tone="warning"
          />
        ) : null}
        {error ? (
          <Alert size="compact" title={t("privateChat.failed")} tone="error">
            {error}
          </Alert>
        ) : null}
      </div>
    </Dialog>
  );
}
