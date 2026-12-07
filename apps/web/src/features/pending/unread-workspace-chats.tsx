import { ChatItemTracking } from "../../components/conversation/chat-item-tracking";
import { markdownPreview } from "../../components/conversation/markdown-preview";
import { ClampedText } from "../../components/ui/clamped-text";
import { relativeWhen } from "../../lib/time-format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  listUnreadWorkspaceChats,
  updateWorkspaceChatRead,
  workspaceChatReadChanged,
  type UnreadWorkspaceChats,
} from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { EmptyState } from "../../components/ui/empty-state";
import { Skeleton } from "../../components/ui/loading";
import { navigateToChat } from "../../lib/in-app-navigation";

export function useUnreadWorkspaceChats() {
  const [page, setPage] = useState<UnreadWorkspaceChats>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>(undefined);
  const load = useCallback((cursor = "") => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    void listUnreadWorkspaceChats(cursor, { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setPage((previous) =>
          cursor && previous
            ? {
                ...next,
                total: previous.total,
                sessions: Array.from(
                  new Map(
                    [...previous.sessions, ...next.sessions].map((chat) => [
                      chat.id,
                      chat,
                    ]),
                  ).values(),
                ),
              }
            : next,
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
  }, []);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") load();
    };
    refresh();
    const poll = window.setInterval(refresh, 20_000);
    window.addEventListener(workspaceChatReadChanged, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      request.current?.abort();
      window.clearInterval(poll);
      window.removeEventListener(workspaceChatReadChanged, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  return { page, busy, failed, setFailed, load };
}

export function UnreadWorkspaceChatsView({
  workspaceNames,
  state: { page, busy, failed, setFailed, load },
}: {
  workspaceNames: ReadonlyMap<string, string>;
  state: ReturnType<typeof useUnreadWorkspaceChats>;
}) {
  const { t } = useTranslation("pending");
  const rows = useMemo(
    () =>
      page?.sessions.map((chat) => ({
        chat,
        preview: chat.answerExcerpt && markdownPreview(chat.answerExcerpt),
      })),
    [page?.sessions],
  );
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label={t("page.unreadChats")}
    >
      {failed ? (
        <Alert
          size="compact"
          title={t("page.unreadFailed")}
          actions={
            <Button size="sm" onClick={() => load()}>
              {t("page.retry")}
            </Button>
          }
        />
      ) : null}
      {!page && busy ? (
        <Skeleton label={t("page.loadingUnread")} className="h-12 w-full" />
      ) : null}
      {page?.sessions.length === 0 && !busy ? (
        <EmptyState body={null} title={t("page.noUnreadChats")} />
      ) : null}
      {rows?.length ? (
        <ul className="divide-y divide-line rounded-lg border border-line bg-panel">
          {rows.map(({ chat, preview }) => (
            <li
              key={chat.id}
              className="relative grid min-w-0 gap-1 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
            >
              <div className="grid min-w-0 gap-1">
                <Button
                  className="static h-auto justify-start p-0 text-left whitespace-normal after:absolute after:inset-0 after:content-['']"
                  variant="bare"
                  onClick={() => navigateToChat(chat.id, chat.workspaceId)}
                >
                  <span className="min-w-0 wrap-anywhere">
                    {chat.title || t("page.untitled")}
                  </span>
                </Button>
                <div className="flex min-w-0 items-baseline gap-1 text-xs text-ink-faint">
                  <span
                    className="min-w-0 truncate"
                    title={workspaceNames.get(chat.workspaceId)}
                  >
                    {workspaceNames.get(chat.workspaceId) ||
                      t("page.workspace")}
                  </span>
                  {chat.answerAt ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <time
                        className="shrink-0 whitespace-nowrap"
                        dateTime={chat.answerAt}
                        title={chat.answerAt}
                      >
                        {relativeWhen(chat.answerAt)}
                      </time>
                    </>
                  ) : null}
                </div>
                {preview ? (
                  <ClampedText
                    clamp={1}
                    tone="muted"
                    toggleClassName="relative z-1"
                  >
                    {preview.kind === "text"
                      ? preview.text
                      : t(`page.previewBlock.${preview.kind}`)}
                  </ClampedText>
                ) : null}
              </div>
              <div className="relative z-1 flex flex-wrap items-center justify-end gap-1">
                {chat.canTrack ? (
                  <ChatItemTracking
                    sessionId={chat.id}
                    title={chat.title}
                    showLabel
                  />
                ) : null}
                {chat.answerRevision ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void updateWorkspaceChatRead(chat.id, {
                        revision: chat.answerRevision,
                      }).catch(() => setFailed(true))
                    }
                  >
                    {t("page.markChatRead")}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {page?.nextCursor ? (
        <Button
          className="self-start"
          size="sm"
          disabled={busy}
          onClick={() => load(page.nextCursor)}
        >
          {t("page.moreUnreadChats")}
        </Button>
      ) : null}
    </section>
  );
}
