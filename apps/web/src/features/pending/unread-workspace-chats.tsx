import { ChatItemTracking } from "../../components/conversation/chat-item-tracking";
import { markdownPreview } from "../../components/conversation/markdown-preview";
import { ClampedText } from "../../components/ui/clamped-text";
import { CompactTime } from "../../components/ui/compact-time";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { updateWorkspaceChatRead, workspaceChatReadChanged } from "../../api";
import {
  unreadWorkspaceChats,
  unreadWorkspaceChatsPage,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { EmptyState } from "../../components/ui/empty-state";
import { Skeleton } from "../../components/ui/loading";
import { navigateToChat } from "../../lib/in-app-navigation";

/**
 * The person's unread chats across workspaces: the first page kept current
 * by live/ (unreadWorkspaceChats), later pages added on request until the
 * next change reads the first page again.
 */
export function useUnreadWorkspaceChats() {
  const first = useLive(unreadWorkspaceChats, undefined);
  const setPage = useLiveMutation(unreadWorkspaceChats, undefined);
  const refreshPage = useLiveRefresh(unreadWorkspaceChats, undefined);
  const [more, setMore] = useState<{ busy: boolean; failed: boolean }>({
    busy: false,
    failed: false,
  });
  const request = useRef(0);
  const page = first.data;
  const load = useCallback(
    (cursor = "") => {
      const mine = ++request.current;
      setMore({ busy: true, failed: false });
      const done = (failed: boolean) => {
        if (mine === request.current) setMore({ busy: false, failed });
      };
      if (!cursor) {
        void refreshPage().then(
          () => done(false),
          () => done(true),
        );
        return;
      }
      unreadWorkspaceChatsPage(cursor).then(
        (next) => {
          if (mine !== request.current) return;
          setPage((previous) =>
            previous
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
          done(false);
        },
        () => done(true),
      );
    },
    [refreshPage, setPage],
  );
  // This tab's own "mark read" shows at once.
  useEffect(() => {
    const reread = () => void refreshPage().catch(() => undefined);
    window.addEventListener(workspaceChatReadChanged, reread);
    return () => window.removeEventListener(workspaceChatReadChanged, reread);
  }, [refreshPage]);
  const setFailed = useCallback(
    (failed: boolean) => setMore((current) => ({ ...current, failed })),
    [],
  );
  return {
    page,
    busy: first.loading || more.busy,
    failed: more.failed || (first.error !== undefined && !more.busy),
    setFailed,
    load,
  };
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
                      <CompactTime at={chat.answerAt} className="shrink-0" />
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
