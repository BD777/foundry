import { useMemo } from "react";
import type { AgentSession, ChatThread } from "@bd777/foundry-protocol";
import { useChatGroupMembers } from "../session/use-chat-group-members";
import { useChatArchive } from "./use-chat-archive";

export interface ArchiveListsInput {
  workspaceId: string;
  /** The Chats page is shown, and not embedded in another page. */
  active: boolean;
  embedded: boolean;
  ready: boolean;
  /** The archive view is shown. */
  archivedView: boolean;
  /** The chat list's native chats and sessions. */
  nativeChats: ChatThread[];
  sessions: AgentSession[];
}

/**
 * The chat list's chats and sessions together with the archived ones the
 * archive holds and a folder's members older than the list's own window;
 * with the archive and the folder members that hold them.
 */
export function useArchiveLists({
  workspaceId,
  active,
  embedded,
  ready,
  archivedView,
  nativeChats: listedNativeChats,
  sessions: listedSessions,
}: ArchiveListsInput) {
  const archive = useChatArchive(workspaceId, {
    active: active && !embedded,
    rows: archivedView,
    listed: { chats: listedNativeChats, sessions: listedSessions },
  });
  const nativeChats = useMemo(
    () => [
      ...listedNativeChats,
      ...archive.chats.filter(
        (chat) => !listedNativeChats.some((item) => item.id === chat.id),
      ),
    ],
    [listedNativeChats, archive.chats],
  );
  const archiveSessions = useMemo(
    () => [
      ...listedSessions,
      ...archive.sessions.filter(
        (session) => !listedSessions.some((item) => item.id === session.id),
      ),
    ],
    [listedSessions, archive.sessions],
  );
  // A folder's chats older than the list's own window; the folder reads them
  // on demand instead of hiding them.
  const groupMembers = useChatGroupMembers(
    workspaceId,
    active && ready && !archivedView,
  );
  const sessions = useMemo(() => {
    if (!groupMembers.sessions.length) return archiveSessions;
    const known = new Set(archiveSessions.map((session) => session.id));
    return [
      ...archiveSessions,
      ...groupMembers.sessions.filter((session) => !known.has(session.id)),
    ];
  }, [archiveSessions, groupMembers.sessions]);
  return { archive, groupMembers, nativeChats, sessions };
}
