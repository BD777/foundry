import { request, type RequestOptions } from "./http";

export interface UnreadWorkspaceChat {
  id: string;
  workspaceId: string;
  title: string;
  answerRevision?: string;
  answerAt?: string;
  answerExcerpt?: string;
  canTrack: boolean;
  activityAt: string;
}

export interface UnreadWorkspaceChats {
  sessions: UnreadWorkspaceChat[];
  total: number;
  nextCursor?: string;
}

export interface WorkspaceChatRead {
  revision: string;
  forced?: boolean;
}

export const workspaceChatReadChanged = "foundry:workspace-chat-read-changed";

export function listUnreadWorkspaceChats(
  cursor = "",
  options: RequestOptions = {},
): Promise<UnreadWorkspaceChats> {
  return request(
    "GET",
    `/api/unread-workspace-chats?${new URLSearchParams({ cursor })}`,
    options,
  );
}

export function listWorkspaceChatReads(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<Record<string, WorkspaceChatRead>> {
  return request(
    "GET",
    `/api/workspace-chat-read-state?${new URLSearchParams({ workspaceId })}`,
    options,
  );
}

export async function updateWorkspaceChatRead(
  sessionId: string,
  body: { revision?: string; unread?: boolean; open?: boolean },
): Promise<WorkspaceChatRead> {
  const state = await request<WorkspaceChatRead>(
    "PUT",
    `/api/agent-sessions/${encodeURIComponent(sessionId)}/chat-read-state`,
    { body },
  );
  window.dispatchEvent(new Event(workspaceChatReadChanged));
  return state;
}
