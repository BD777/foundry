import { useCallback, useEffect, useState } from "react";
import { navigateToChat } from "../../lib/in-app-navigation";
import type { ChatListItem } from "./chat-surface-types";
import type { ChildChat } from "./context/child-chats";

/**
 * The child session open beside the chat, if any. Its answers count as read
 * while it shows, in the list that also holds the chat's own row.
 */
export function useSideChat({
  chats,
  children,
  threadKey,
}: {
  chats: readonly ChatListItem[];
  children: readonly ChildChat[];
  threadKey: string;
}) {
  const [opened, setOpened] = useState<{ threadKey: string; id: string }>();
  const id = opened?.threadKey === threadKey ? opened.id : "";
  const child = id
    ? children.find(({ sessionId }) => sessionId === id)
    : undefined;
  const row = child
    ? chats.find((chat) => chat.id === id || chat.foundrySessionId === id)
    : undefined;
  const unread = Boolean(row?.unread);
  const onRead = row?.onRead;
  useEffect(() => {
    if (!unread || !onRead) return;
    const read = () => {
      if (document.visibilityState === "visible") onRead();
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [onRead, unread]);
  const workspaceId = child?.workspaceId;
  return {
    child,
    open: useCallback(
      (next: ChildChat) => setOpened({ threadKey, id: next.sessionId }),
      [threadKey],
    ),
    close: useCallback(() => setOpened(undefined), []),
    openAlone: useCallback(
      () => navigateToChat(id, workspaceId),
      [id, workspaceId],
    ),
  };
}
