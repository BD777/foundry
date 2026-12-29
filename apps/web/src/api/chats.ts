import type {
  ArchiveChatsInput as ChatArchiveInput,
  ArchiveChatsResult as ChatArchiveResult,
  AgentSession,
  ChatDoneResult,
  ChatAttachment,
  ChatLayout,
  ChatQueue,
  ChatThread,
  ChatTitle,
  EditChatQueueItemInput,
  TranscriptMessage,
  EnqueueChatMessageInput,
  SessionPurgeSummary,
} from "@bd777/foundry-protocol";
import type { UploadChatAttachmentsInput } from "../api-types";
import { apiBaseUrl } from "../lib/api-base-url";
import {
  apiErrorOf,
  apiFetch,
  notifyAuthRequired,
  request,
  requestInit,
  sharedGetJSON,
  sharedReads,
  type RequestOptions,
} from "./http";

export function getChatLayout(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<ChatLayout> {
  return sharedGetJSON(
    `/api/chat-layout?workspaceId=${encodeURIComponent(workspaceId)}`,
    options,
  );
}

export function saveChatLayout(
  workspaceId: string,
  layout: ChatLayout,
): Promise<ChatLayout> {
  return request("POST", "/api/chat-layout", {
    body: { workspaceId, expectedRevision: layout.revision, layout },
  });
}

/** Each folder's listable chats: what it draws now and what it still holds. */
export function getChatGroupMemberCounts(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<Record<string, number>> {
  return sharedGetJSON(
    `/api/chat-layout/member-counts?workspaceId=${encodeURIComponent(workspaceId)}`,
    options,
  );
}

/** One page of a folder's chats the chat list's window left out. */
export function getChatGroupMembers(
  workspaceId: string,
  groupId: string,
  cursor: string,
  options: RequestOptions = {},
): Promise<{ sessions: AgentSession[]; nextCursor: string }> {
  const query = new URLSearchParams({ workspaceId, groupId });
  if (cursor) query.set("cursor", cursor);
  return sharedGetJSON(`/api/chat-layout/members?${query}`, options);
}

export function deleteChatGroup(
  workspaceId: string,
  groupId: string,
  expectedRevision: number,
): Promise<ChatLayout> {
  return request("POST", "/api/chat-layout/delete-group", {
    body: { workspaceId, groupId, expectedRevision },
  });
}

export function listChatTitles(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<ChatTitle[]> {
  return sharedGetJSON(
    `/api/chat-titles?workspaceId=${encodeURIComponent(workspaceId)}`,
    options,
  );
}

export function renameChat(
  chatId: string,
  workspaceId: string,
  title: string,
): Promise<ChatTitle> {
  return request("POST", `/api/chats/${encodeURIComponent(chatId)}/title`, {
    body: { workspaceId, title },
  });
}

export function recapChatTitle(
  chatId: string,
  workspaceId: string,
): Promise<AgentSession> {
  return request(
    "POST",
    `/api/chats/${encodeURIComponent(chatId)}/recap-title`,
    { body: { workspaceId } },
  );
}

export function getChat(
  chatId: string,
  options: RequestOptions = {},
): Promise<ChatThread> {
  return request("GET", `/api/chats/${encodeURIComponent(chatId)}`, options);
}

/** A page of a native chat's earlier log, read from its device. */
export interface NativeChatHistoryPage {
  transcript: TranscriptMessage[];
  /** Where the page starts in the log; 0 at the log's start. */
  before: number;
}

export function getNativeChatHistory(
  chatId: string,
  before: number,
  options: RequestOptions = {},
): Promise<NativeChatHistoryPage> {
  return request(
    "GET",
    `/api/chats/${encodeURIComponent(chatId)}/history?before=${before}`,
    options,
  );
}

export function uploadChatAttachments(
  input: UploadChatAttachmentsInput,
): Promise<ChatAttachment[]> {
  const body = new FormData();
  body.set("workspaceId", input.workspaceId);
  input.files.forEach((file) => body.append("files", file));
  return request("POST", "/api/attachments", { body });
}

/**
 * How a change to a chat's queue went. A refusal (409) carries the queue as
 * the server has it now and why: the message was already sent ("already_sent"),
 * is being sent ("sending"), or the queue changed ("changed").
 */
export type ChatQueueResult =
  | { ok: true; queue: ChatQueue }
  | {
      ok: false;
      status: number;
      error: string;
      code?: "already_sent" | "sending" | "changed";
      queue?: ChatQueue;
    };

async function chatQueueRequest(
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<ChatQueueResult> {
  const response = await apiFetch(
    `${apiBaseUrl}${path}`,
    requestInit(method, { body, idempotencyKey }),
  );
  return chatQueueResult(
    response.status,
    await response.text().catch(() => ""),
    path,
  );
}

function chatQueueResult(
  status: number,
  text: string,
  path: string,
): ChatQueueResult {
  let payload:
    | (ChatQueue & {
        error?: string;
        code?: "already_sent" | "sending" | "changed";
        queue?: ChatQueue;
      })
    | undefined;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (status >= 200 && status < 300 && payload)
    return { ok: true, queue: payload };
  return {
    ok: false,
    status,
    error: payload?.error ?? `${path} returned ${status}`,
    code: payload?.code,
    queue: payload?.queue,
  };
}

function chatQueuePath(chatId: string, rest = ""): string {
  return `/api/chats/${encodeURIComponent(chatId)}/queue${rest}`;
}

/** The chat's queue; tabs showing the chat share the read (sharedReads). */
export async function getChatQueue(
  chatId: string,
  options: RequestOptions = {},
): Promise<ChatQueueResult> {
  const path = chatQueuePath(chatId);
  const answer = await sharedReads.read(path, options.signal);
  if (answer.status === 401) notifyAuthRequired();
  return chatQueueResult(answer.status, answer.body, path);
}

/** The idempotency key makes a repeated request (a reload, another tab) add the message once. */
export function enqueueChatMessage(
  chatId: string,
  input: EnqueueChatMessageInput,
  idempotencyKey: string,
): Promise<ChatQueueResult> {
  return chatQueueRequest("POST", chatQueuePath(chatId), input, idempotencyKey);
}

export function editChatQueueItem(
  chatId: string,
  itemId: string,
  input: EditChatQueueItemInput,
): Promise<ChatQueueResult> {
  return chatQueueRequest(
    "PATCH",
    chatQueuePath(chatId, `/${encodeURIComponent(itemId)}`),
    input,
  );
}

export function deleteChatQueueItem(
  chatId: string,
  itemId: string,
): Promise<ChatQueueResult> {
  return chatQueueRequest(
    "DELETE",
    chatQueuePath(chatId, `/${encodeURIComponent(itemId)}`),
  );
}

export function reorderChatQueue(
  chatId: string,
  itemIds: string[],
  expectedRevision: number,
): Promise<ChatQueueResult> {
  return chatQueueRequest("PUT", chatQueuePath(chatId, "/order"), {
    itemIds,
    expectedRevision,
  });
}

export function steerChatQueueItem(
  chatId: string,
  itemId: string,
): Promise<ChatQueueResult> {
  return chatQueueRequest(
    "POST",
    chatQueuePath(chatId, `/${encodeURIComponent(itemId)}/steer`),
  );
}

export function retryChatQueueItem(
  chatId: string,
  itemId: string,
): Promise<ChatQueueResult> {
  return chatQueueRequest(
    "POST",
    chatQueuePath(chatId, `/${encodeURIComponent(itemId)}/retry`),
  );
}

export type {
  ArchiveChatsInput as ChatArchiveInput,
  ArchiveChatsResult as ChatArchiveResult,
} from "@bd777/foundry-protocol";

async function archiveRequest(
  path: string,
  input: ChatArchiveInput,
): Promise<ChatArchiveResult> {
  const response = await apiFetch(
    `${apiBaseUrl}${path}`,
    requestInit("POST", { body: input }),
  );
  const body = await response.text();
  if (!response.ok) {
    if (response.status === 409) {
      try {
        const result = JSON.parse(body) as ChatArchiveResult;
        if (Array.isArray(result.blockers) && result.blockers.length)
          return result;
      } catch {
        /* An ordinary API error has no preflight result. */
      }
    }
    throw apiErrorOf(body, path, response.status);
  }
  return JSON.parse(body) as ChatArchiveResult;
}

export function archiveChats(
  input: ChatArchiveInput,
): Promise<ChatArchiveResult> {
  return archiveRequest("/api/chats/archive", input);
}

export function unarchiveChats(
  input: ChatArchiveInput,
): Promise<ChatArchiveResult> {
  return archiveRequest("/api/chats/unarchive", input);
}

export function retryNativeArchive(
  chatId: string,
  workspaceId: string,
): Promise<void> {
  return request(
    "POST",
    `/api/chats/${encodeURIComponent(chatId)}/native-archive/retry`,
    {
      body: { workspaceId },
    },
  );
}

export async function listArchivedChats(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<{
  chats: ChatThread[];
  sessions: AgentSession[];
}> {
  const query = new URLSearchParams({ workspaceId, archived: "only" });
  // The rows an archive list draws; their prompts are read with the chat.
  const sessionQuery = new URLSearchParams(query);
  sessionQuery.set("view", "list");
  const [chats, sessions] = await Promise.all([
    sharedGetJSON<ChatThread[] | null>("/api/chats?" + query, options),
    sharedGetJSON<AgentSession[] | null>(
      "/api/agent-sessions?" + sessionQuery,
      options,
    ),
  ]);
  return { chats: chats ?? [], sessions: sessions ?? [] };
}

/** How many chats the archive lists, without reading them. */
export async function getArchivedChatCount(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<number> {
  const query = new URLSearchParams({ workspaceId });
  const answer = await sharedGetJSON<{ count: number }>(
    "/api/agent-sessions/archive-count?" + query,
    options,
  );
  return answer.count;
}

/**
 * The person's Done on a private chat (a chat or session id): the server
 * stops it if it runs, deletes it for good and asks its device to remove
 * the session's files (`devicePending` until the device confirms).
 */
export function finishPrivateChat(id: string): Promise<ChatDoneResult> {
  return request("POST", `/api/chats/${encodeURIComponent(id)}/done`);
}

/** Deleted private chats of a workspace whose device has not removed their files yet. */
export function getSessionPurges(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<SessionPurgeSummary> {
  return sharedGetJSON(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/session-purges`,
    options,
  );
}
