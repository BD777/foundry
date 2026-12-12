import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentSession, ChatThread } from "@bd777/foundry-protocol";
import { toast } from "../../../components/ui/toast";
import { i18n } from "../../../i18n";
import { archiveBlockerReason } from "./chat-archive-reasons";
import {
  archiveChats,
  getArchivedChatCount,
  getChat,
  listArchivedChats,
  unarchiveChats,
  type ChatArchiveInput,
  type ChatArchiveResult,
} from "../../../api";
import { useSingleFlight } from "../../../lib/single-flight";
import { useStreamEvent } from "../../../stream";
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
}

/** An archived native chat opened by id that no list holds. */
interface OpenedChat {
  workspaceId: string;
  id: string;
  /** Absent while it is read, and when it is not an archived chat. */
  chat?: ChatThread;
  done: boolean;
}

const rowsRefreshMs = 15_000;

/**
 * Archive data is separate from the active list, including while it is empty.
 *
 * The rows (every archived chat of the workspace, large) are read only while
 * the archive view is shown; elsewhere the count is read, and a chat opened by
 * link is read on its own (`openChat`). Reads are one at a time: one asked for
 * while another runs waits for a single follow-up. They follow the events that
 * change archives (an archive or restore moves the chat layout, a native
 * archive removes the chat from the chat list), a resync and the tab becoming
 * visible; only the rows also read on a timer, for changes no event announces.
 */
export function useChatArchive(
  workspaceId: string,
  { active, rows }: ChatArchiveScope,
) {
  const [data, setData] = useState<{
    workspaceId: string;
    chats: ChatThread[];
    sessions: AgentSession[];
  }>({ workspaceId, chats: [], sessions: [] });
  const [count, setCount] = useState<{ workspaceId: string; value: number }>();
  const [opened, setOpened] = useState<OpenedChat>();
  const [overrides, setOverrides] = useState<{
    workspaceId: string;
    hidden: Set<string>;
    restored: Set<string>;
  }>({ workspaceId, hidden: new Set(), restored: new Set() });
  const [undo, setUndo] = useState<ChatArchiveResult>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mutation = useRef(0);
  const current = useRef(workspaceId);
  current.current = workspaceId;
  // Rows once read stay held after the view closes, so a chat opened from
  // it is found at once; events keep them current (no timer), and they are
  // read again when the view opens.
  const held = useRef(data);
  held.current = data;
  const wantsRows = useRef(false);
  wantsRows.current =
    rows ||
    (held.current.workspaceId === workspaceId &&
      held.current.chats.length + held.current.sessions.length > 0);
  const refresh = useSingleFlight(async (signal) => {
    const revision = mutation.current;
    const readsRows = wantsRows.current;
    const stale = () =>
      signal.aborted ||
      current.current !== workspaceId ||
      revision !== mutation.current;
    try {
      if (!readsRows) {
        const value = await getArchivedChatCount(workspaceId, { signal });
        if (stale()) return;
        setCount({ workspaceId, value });
        setError("");
        return;
      }
      const next = await listArchivedChats(workspaceId, { signal });
      if (stale()) return;
      setData({ ...next, workspaceId });
      setCount({
        workspaceId,
        value: archivedChatRows(next.chats, next.sessions, noneRestored, {})
          .length,
      });
      const archivedIds = new Set(
        [...next.chats, ...next.sessions].map((chat) => chat.id),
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
      setError("");
    } catch (error) {
      if (!stale())
        setError(String(error instanceof Error ? error.message : error));
    }
  });
  useEffect(() => {
    setUndo(undefined);
  }, [rows, workspaceId]);
  // A hidden tab reads nothing (every open tab reading the archive competed
  // with archive requests for the server, DEV-060); it reads as it is shown.
  const readNow = () => {
    if (active && workspaceId && document.visibilityState === "visible")
      void refresh();
  };
  const wasShowingRows = useRef(rows);
  const readNowRef = useRef(readNow);
  readNowRef.current = readNow;
  useEffect(() => {
    if (!active || !workspaceId) return;
    const read = () => readNowRef.current();
    // Closing the view reads nothing: what it showed is already held.
    if (!(wasShowingRows.current && !rows)) read();
    wasShowingRows.current = rows;
    document.addEventListener("visibilitychange", read);
    const timer = rows ? window.setInterval(read, rowsRefreshMs) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.clearInterval(timer);
    };
  }, [active, rows, workspaceId, refresh]);
  const streamOptions = {
    workspaceId: workspaceId || undefined,
    onResync: () => readNowRef.current(),
  };
  useStreamEvent(
    "chat_layout_changed",
    () => readNowRef.current(),
    streamOptions,
  );
  useStreamEvent(
    "chats_changed",
    (payload) => {
      if (payload.removed.length) readNowRef.current();
    },
    streamOptions,
  );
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
    mutation.current += 1;
    setBusy(true);
    setError("");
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
  const rowsShown = data.workspaceId === workspaceId ? data : noArchive;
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
    count: count?.workspaceId === workspaceId ? count.value : undefined,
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
