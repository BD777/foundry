import { useCallback, useEffect, useRef, useState } from "react";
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

export function UnreadWorkspaceChatsView({
  workspaceNames,
}: {
  workspaceNames: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation("pending");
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
      {page?.sessions.length ? (
        <ul className="divide-y divide-line rounded-lg border border-line bg-panel">
          {page.sessions.map((chat) => (
            <li
              key={chat.id}
              className="flex min-w-0 items-center gap-2 px-3 py-2"
            >
              <Button
                className="h-auto min-w-0 flex-1 justify-start whitespace-normal text-left"
                variant="ghost"
                onClick={() => navigateToChat(chat.id, chat.workspaceId)}
              >
                <span className="grid min-w-0 gap-0.5 break-words">
                  <span>{chat.title || t("page.untitled")}</span>
                  <span className="text-xs text-ink-faint">
                    {workspaceNames.get(chat.workspaceId)}
                  </span>
                </span>
              </Button>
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
