import type { WorkspaceProjection } from "@bd777/foundry-protocol";
import type { TurnHandoffLookups } from "../../../components/conversation/turn-handoffs";
import type { ChatSessionThread } from "../chat-types";
import type { ChatSessionLink } from "./chat-session-model";

/**
 * How a turn's handoffs are named: from the sessions the chats hold (a
 * created session is its parent's child with the call's title), the links
 * the chats name, and the project list.
 */
export function chatHandoffLookups(
  threads: readonly ChatSessionThread[],
  linkOf: (sessionId: string) => ChatSessionLink | null | undefined,
  workspaces: readonly WorkspaceProjection[] | undefined,
): TurnHandoffLookups {
  const sessionsById = new Map(
    threads.flatMap((thread) =>
      thread.sessions.map((session) => [session.id, session] as const),
    ),
  );
  return {
    session: (sessionId) => {
      const listed = sessionsById.get(sessionId);
      const link = linkOf(sessionId);
      if (!listed && !link) return undefined;
      return {
        title: link?.title ?? listed?.title,
        workspaceId: listed?.workspaceId ?? link?.workspaceId,
        status: listed?.status,
      };
    },
    childSession: (parentId, title, workspaceId) => {
      const child = [...sessionsById.values()]
        .filter(
          (session) =>
            session.parentSessionId === parentId &&
            session.title.trim() === title.trim() &&
            (!workspaceId || session.workspaceId === workspaceId),
        )
        .sort(
          (left, right) =>
            Date.parse(left.startedAt ?? left.lastActivityAt ?? "") -
            Date.parse(right.startedAt ?? right.lastActivityAt ?? ""),
        )
        .at(-1);
      return child
        ? {
            sessionId: child.id,
            title: child.title,
            workspaceId: child.workspaceId,
            status: child.status,
          }
        : undefined;
    },
    workspace: (workspaceId) =>
      workspaces?.find((entry) => entry.id === workspaceId)?.name,
  };
}
