import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentSession, ChatThread } from "@bd777/foundry-protocol";
import { toast } from "../../../components/ui/toast";
import { i18n } from "../../../i18n";
import { archiveBlockerReason } from "./chat-archive-reasons";
import {
  archiveChats,
  getChat,
  unarchiveChats,
  type ChatArchiveInput,
  type ChatArchiveResult,
} from "../../../api";
import {
  archivedChatCount,
  archivedChats,
  liveStore,
  useLive,
} from "../../../live";
import { archivedChatRows } from "./chat-archive-model";

// What another workspace's archive shows here. One object for every render:
// a fresh empty list each time made everything derived from the archive new
// on every render, and useDeferredValue in the chat feature then rendered
// the app again without end while Chats was not open (DEV-152).
const noArchive: { chats: ChatThread[]; sessions: AgentSession[] } = {
  chats: [],
  sessions: [],
};
const noneRestored = new Set<string>();

/** What the archive reads for the page: the count, its rows, one chat. */
export interface ChatArchiveScope {
  /** The Chats page shows an archive entry: its count is kept current. */
  active: boolean;
  /** The archive view is shown: its rows are read and kept current. */
  rows: boolean;
  /** The chat list's chats and sessions (the active ones it shows). */
  listed?: { chats: readonly ChatThread[]; sessions: readonly AgentSession[] };
}

/** An archived native chat opened by id that no list holds. */
interface OpenedChat {
  workspaceId: string;
  id: string;
  /** Absent while it is read, and when it is not an archived chat. */
  chat?: ChatThread;
  done: boolean;
}

/**
 * Archive data is separate from the active list, including while it is empty.
 *
 * The rows (every archived chat of the workspace, large) are read only while
 * the archive view is shown, and held after it closes; elsewhere the count is
 * read, and a chat opened by link is read on its own (`openChat`). live/
 * keeps both current (archivedChats, archivedChatCount).
 */
export function useChatArchive(
  workspaceId: string,
  { active, rows, listed }: ChatArchiveScope,
) {
  const [opened, setOpened] = useState<OpenedChat>();
  const [overrides, setOverrides] = useState<{
    workspaceId: string;
    hidden: Set<string>;
    restored: Set<string>;
  }>({ workspaceId, hidden: new Set(), restored: new Set() });
  const [undo, setUndo] = useState<ChatArchiveResult>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const current = useRef(workspaceId);
  current.current = workspaceId;
  const scope = { workspaceId };
  // A change made here (an embedded chat, while the page shows no archive
  // entry) keeps what it read shown.
  const [changedIn, setChangedIn] = useState<string>();
  const on = Boolean(workspaceId) && (active || changedIn === workspaceId);
  // Rows once read stay held after the view closes, so a chat opened from
  // it is found at once; events keep them current, and they are read again
  // when the view opens.
  const heldRows = liveStore.snapshot(archivedChats, scope).data;
  const holdsRows =
    heldRows !== undefined &&
    heldRows.chats.length + heldRows.sessions.length > 0;
  const readsRows = on && (rows || holdsRows);
  const rowsRead = useLive(archivedChats, scope, { enabled: readsRows });
  const countRead = useLive(archivedChatCount, scope, {
    enabled: on && !readsRows,
  });
  const data = rowsRead.data;
  const shownError = readsRows ? rowsRead.error : countRead.error;
  const error =
    shownError === undefined
      ? ""
      : String(shownError instanceof Error ? shownError.message : shownError);
  // Reads what the archive shows now; a failure shows as `error`. After a
  // change made here it is read even while the page shows no archive.
  const refresh = useCallback(
    () =>
      (rows || holdsRows
        ? liveStore.refresh(archivedChats, { workspaceId }, { hold: true })
        : liveStore.refresh(archivedChatCount, { workspaceId }, { hold: true })
      ).catch(() => undefined),
    [rows, holdsRows, workspaceId],
  );
  // Opening the view reads the rows it held again; closing it reads nothing.
  const wasShowingRows = useRef(rows);
  useEffect(() => {
    const opening = rows && !wasShowingRows.current;
    wasShowingRows.current = rows;
    if (opening && on && holdsRows)
      void liveStore
        .refresh(archivedChats, { workspaceId })
        .catch(() => undefined);
  }, [rows, on, holdsRows, workspaceId]);
  // What the person archived or restored here shows until the rows hold it.
  useEffect(() => {
    if (!data) return;
    const archivedIds = new Set(
      [...data.chats, ...data.sessions].map((chat) => chat.id),
    );
    setOverrides((previous) =>
      previous.workspaceId === workspaceId
        ? {
            ...previous,
            hidden: new Set(
              [...previous.hidden].filter((id) => archivedIds.has(id)),
            ),
            restored: new Set(
              [...previous.restored].filter((id) => !archivedIds.has(id)),
            ),
          }
        : previous,
    );
  }, [data, workspaceId]);
  // A chat archived here is hidden until the chat list no longer shows it
  // as active; then the list itself leaves it out, and should it come back
  // (restored elsewhere) it shows, whether or not the rows were read.
  useEffect(() => {
    if (!listed) return;
    const active = new Set(
      [...listed.chats, ...listed.sessions]
        .filter((chat) => !chat.archivedAt)
        .map((chat) => chat.id),
    );
    setOverrides((previous) => {
      if (previous.workspaceId !== workspaceId) return previous;
      const hidden = new Set(
        [...previous.hidden].filter((id) => active.has(id)),
      );
      return hidden.size === previous.hidden.size
        ? previous
        : { ...previous, hidden };
    });
  }, [listed?.chats, listed?.sessions, workspaceId, overrides.hidden]);
  useEffect(() => {
    setUndo(undefined);
  }, [rows, workspaceId]);
  const opening = useRef("");
  const openChat = useCallback(
    async (id: string) => {
      const key = `${workspaceId}\u0000${id}`;
      if (opening.current === key) return;
      opening.current = key;
      setOpened((previous) =>
        previous?.id === id && previous.workspaceId === workspaceId
          ? previous
          : { workspaceId, id, done: false },
      );
      let chat: ChatThread | undefined;
      try {
        const read = await getChat(id);
        if (
          read.archivedAt &&
          (!read.workspaceId || read.workspaceId === workspaceId)
        )
          chat = read;
      } catch {
        // Not a chat of this workspace: the chat is reported missing.
      }
      opening.current = "";
      if (current.current === workspaceId)
        setOpened((previous) =>
          previous?.id === id && previous.workspaceId === workspaceId
            ? { ...previous, chat, done: true }
            : previous,
        );
    },
    [workspaceId],
  );
  const change = async (
    input: Omit<ChatArchiveInput, "workspaceId">,
    restore = false,
  ) => {
    if (inFlight.current) throw new Error(i18n.t("chat:archive.operationBusy"));
    inFlight.current = true;
    toast.dismiss("chat-archive-error");
    setChangedIn(workspaceId);
    setBusy(true);
    try {
      const result = await (restore ? unarchiveChats : archiveChats)({
        ...input,
        workspaceId,
      });
      if (current.current !== workspaceId)
        throw new Error(i18n.t("chat:archive.workspaceChanged"));
      if (result.blockers?.length)
        throw new Error(result.blockers.map(archiveBlockerReason).join("; "));
      const ids = restore
        ? (input.chatIds ?? undo?.archived ?? result.archived ?? [])
        : result.archived;
      setOverrides((previous) => {
        const hidden = new Set(
          previous.workspaceId === workspaceId ? previous.hidden : [],
        );
        const restored = new Set(
          previous.workspaceId === workspaceId ? previous.restored : [],
        );
        ids.forEach((id) => {
          if (restore) {
            hidden.delete(id);
            restored.add(id);
          } else {
            hidden.add(id);
            restored.delete(id);
          }
        });
        return { workspaceId, hidden, restored };
      });
      if (restore) {
        setUndo(undefined);
        toast({
          tone: "success",
          title: i18n.t("chat:archive.restored", { count: ids.length }),
        });
      } else setUndo(result);
      await refresh();
      return result;
    } catch (error) {
      if (current.current === workspaceId)
        toast({
          id: "chat-archive-error",
          tone: "error",
          title: i18n.t("chat:archive.failed"),
          description: error instanceof Error ? error.message : String(error),
        });
      throw error;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const rowsShown = data ?? noArchive;
  const openedChat =
    opened?.workspaceId === workspaceId &&
    opened.chat &&
    !rowsShown.chats.some((chat) => chat.id === opened.chat?.id)
      ? opened.chat
      : undefined;
  const shown = useMemo(
    () =>
      openedChat
        ? {
            chats: [...rowsShown.chats, openedChat],
            sessions: rowsShown.sessions,
          }
        : rowsShown,
    [rowsShown, openedChat],
  );
  const hidden = new Set(
    overrides.workspaceId === workspaceId ? overrides.hidden : [],
  );
  [...shown.chats, ...shown.sessions].forEach((chat) => hidden.add(chat.id));
  const restored =
    overrides.workspaceId === workspaceId ? overrides.restored : noneRestored;
  restored.forEach((id) => hidden.delete(id));
  return {
    ...shown,
    /** The archive's rows alone; what the archive view draws. */
    rows: rowsShown,
    /** How many chats the archive holds; absent until it is read. */
    count: data
      ? archivedChatRows(data.chats, data.sessions, noneRestored, {}).length
      : countRead.data,
    hidden,
    restored,
    undo,
    error,
    busy,
    refresh,
    change,
    openChat,
    /** The chat `openChat` last read, once it has. */
    opened: opened?.workspaceId === workspaceId ? opened : undefined,
  };
}
