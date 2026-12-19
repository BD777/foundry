import type {
  AgentBackgroundTaskOutput,
  AgentSession,
  ChatThread,
  SessionLink,
  SessionPurgeSummary,
  SessionWorkList,
} from "@bd777/foundry-protocol";
import {
  getArchivedChatCount,
  getSessionLinks,
  getSessionPurges,
  getSessionWorkPanel,
  isAbortError,
  isDatabaseBusy,
  isNotFoundForCaller,
  listArchivedChats,
  listUnreadWorkspaceChats,
  listWorkspaceChatReads,
  readBackgroundTaskOutput,
  type UnreadWorkspaceChats,
  type WorkspaceChatRead,
} from "../../api";
import { defineLiveResource } from "../define";

/** As much of the end of a log as is shown: the device reads 64 KB. */
export const backgroundOutputShownChars = 64 * 1024;
/**
 * A followed log is read this often even when it does not grow: it keeps
 * the device following (its lease is a minute) and repairs a missed event.
 */
export const backgroundOutputFollowRenewMs = 25_000;
/** A device that cannot follow a log has it read this often instead. */
export const backgroundOutputPollMs = 5_000;

/** A log as shown, and where the next read continues. */
export interface ShownBackgroundOutput {
  output: AgentBackgroundTaskOutput;
  /** The part of the content before lineEnd; the rest is read again. */
  settled: string;
  /** Undefined: the next read reads the end of the log again. */
  lineEnd?: number;
}

/**
 * The log shown after a read. A read that continues another (`from`) adds
 * to what is shown, which keeps the last backgroundOutputShownChars from
 * a line start on; one that continues something else is not used
 * (undefined): the end of the log is read instead.
 */
export function mergeBackgroundOutput(
  shown: ShownBackgroundOutput | undefined,
  read: AgentBackgroundTaskOutput,
): ShownBackgroundOutput | undefined {
  const stable = Math.min(read.stable ?? 0, read.content.length);
  if (read.from === undefined)
    return {
      output: read,
      settled: read.content.slice(0, stable),
      lineEnd: read.lineEnd,
    };
  if (!shown || shown.lineEnd !== read.from) return undefined;
  let settled = shown.settled + read.content.slice(0, stable);
  let open = read.content.slice(stable);
  let truncated = shown.output.truncated;
  if (!shown.output.truncated && !shown.settled) {
    // The end of a log is shown without leading blank lines.
    settled = settled.replace(/^\n+/, "");
    if (!settled) open = open.replace(/^\n+/, "");
  }
  const excess = settled.length + open.length - backgroundOutputShownChars;
  if (excess > 0) {
    truncated = true;
    const cut = settled.indexOf("\n", excess - 1);
    settled = cut < 0 ? "" : settled.slice(cut + 1);
    if (open.length > backgroundOutputShownChars)
      open = open.slice(open.length - backgroundOutputShownChars);
  }
  return {
    output: {
      ...read,
      content: settled + open,
      truncated,
      from: undefined,
    },
    settled,
    lineEnd: read.lineEnd,
  };
}

/**
 * One read of a task's log from its end, for a view that shows it once
 * (a task in a transcript) and keeps nothing.
 */
export function readBackgroundOutput(
  sessionId: string,
  taskId: string,
  options: { signal?: AbortSignal } = {},
): Promise<AgentBackgroundTaskOutput> {
  return readBackgroundTaskOutput(sessionId, taskId, options);
}

/** A background task's log as the view shows it. */
export interface BackgroundOutput {
  shown?: ShownBackgroundOutput;
  /** The device follows the log: it tells when it grows. */
  following: boolean;
  /** Only members read output; this reader is not one. */
  membersOnly: boolean;
  /** The last read's failure; the log shown is the one before it. */
  error?: string;
  /** Whether the task ran when this was read. */
  running: boolean;
}

/**
 * A background task's output. A running task's log is followed: the device
 * tells when it grows and only what was added is read. A device that cannot
 * follow has it read every few seconds instead, and a followed log is read
 * now and then to keep the device following (its lease is a minute) and to
 * repair a missed event. A task that ended is read once. A failed read is
 * reported with the output shown before it, and read again on the same
 * rhythm.
 */
export const backgroundTaskOutput = defineLiveResource<
  BackgroundOutput,
  { sessionId: string; taskId: string; running: boolean }
>({
  name: "backgroundTaskOutput",
  scope: "session",
  read: async ({ sessionId, taskId, running }, signal, current) => {
    try {
      let value = await readBackgroundTaskOutput(sessionId, taskId, {
        signal,
        after: current?.shown?.lineEnd,
        follow: running,
      });
      let shown = mergeBackgroundOutput(current?.shown, value);
      if (!shown) {
        value = await readBackgroundTaskOutput(sessionId, taskId, {
          signal,
          follow: running,
        });
        shown = mergeBackgroundOutput(undefined, value);
      }
      return {
        shown,
        following: value.following === true,
        membersOnly: false,
        running,
      };
    } catch (reason) {
      if (isAbortError(reason)) throw reason;
      const held = { following: false, ...current, running };
      if ((reason as { status?: number }).status === 403)
        return { ...held, membersOnly: true, error: undefined };
      return {
        ...held,
        membersOnly: false,
        error: reason instanceof Error ? reason.message : String(reason),
      };
    }
  },
  changedBy: {
    background_task_output_changed: (change, { sessionId, taskId, running }) =>
      running && change.sessionId === sessionId && change.taskId === taskId
        ? "read"
        : undefined,
  },
  // An announcement reads at once; the single flight keeps the reads in line.
  readDelayMs: 0,
  fallback: {
    whileStreamDown: false,
    pollMs: (output) =>
      !output || !output.running || output.membersOnly
        ? undefined
        : output.following
          ? backgroundOutputFollowRenewMs
          : backgroundOutputPollMs,
  },
});

/**
 * How long a work read the server refused as database_busy waits before its
 * one retry; the server's Retry-After for that answer is 2 seconds.
 */
export const workBusyRetryMs = 2000;

/**
 * The work a chat's panel shows (its timers and agents). The server
 * announces every change of it (session_work_changed); a `Work …` entry of
 * the session's transcript means the same. A busy database is read once
 * more after a pause.
 */
export const sessionWork = defineLiveResource<
  SessionWorkList,
  { sessionId: string }
>({
  name: "sessionWork",
  scope: "session",
  key: ({ sessionId }) => sessionId,
  read: ({ sessionId }) => getSessionWorkPanel(sessionId),
  changedBy: {
    session_work_changed: (payload, { sessionId }) =>
      payload.sessionId === sessionId ? "read" : undefined,
    agent_session_event: (event, { sessionId }) =>
      event.sessionId === sessionId && event.label.startsWith("Work ")
        ? "read"
        : undefined,
  },
  retry: { afterMs: workBusyRetryMs, when: isDatabaseBusy, limit: 1 },
  // A failure is read again on the panel's old rhythm until one succeeds.
  fallback: { failedPollMs: 3_000 },
});

/** What the person read of the chats of one workspace. */
export const workspaceChatReads = defineLiveResource<
  Record<string, WorkspaceChatRead>,
  { workspaceId: string }
>({
  name: "workspaceChatReads",
  scope: "account",
  key: ({ workspaceId }) => workspaceId,
  read: ({ workspaceId }, signal) =>
    listWorkspaceChatReads(workspaceId, { signal }),
  changedBy: {
    account_data_changed: (payload, { workspaceId }) =>
      payload.resources.includes("chatReadState") &&
      (payload.workspaceId === undefined || payload.workspaceId === workspaceId)
        ? "read"
        : undefined,
  },
});

/**
 * New input of a chat (a message, a timer, the assistant) clears its answer,
 * so the chat leaves the unread list: read when it is one listed, or may be
 * one on a later page.
 */
function newInput(
  session: AgentSession,
  _: void,
  unread: UnreadWorkspaceChats | undefined,
): "read" | undefined {
  return !unread ||
    unread.nextCursor ||
    unread.sessions.some((chat) => chat.id === session.id)
    ? "read"
    : undefined;
}

/**
 * The first page of the person's chats with an answer they have not read,
 * across workspaces. It changes with what they read, with their pending
 * items (a chat's waiting count), and with the answers, new input, titles
 * and archive of the chats.
 */
export const unreadWorkspaceChats = defineLiveResource<UnreadWorkspaceChats>({
  name: "unreadWorkspaceChats",
  scope: "account",
  read: (_, signal) => listUnreadWorkspaceChats("", { signal }),
  changedBy: {
    account_data_changed: (payload) =>
      payload.resources.includes("chatReadState") ||
      payload.resources.includes("pendingItems")
        ? "read"
        : undefined,
    agent_session_completed: () => "read",
    agent_session_created: newInput,
    agent_session_started: newInput,
    agent_session_resumed: newInput,
    chat_titles_changed: () => "read",
    chat_layout_changed: () => "read",
  },
  fallback: { failedPollMs: 20_000 },
});

/** A later page of unreadWorkspaceChats, for the person's "more". */
export function unreadWorkspaceChatsPage(
  cursor: string,
): Promise<UnreadWorkspaceChats> {
  return listUnreadWorkspaceChats(cursor);
}

/** An archive or restore moves the chat layout. */
function archiveMoved(
  payload: { workspaceId: string },
  { workspaceId }: { workspaceId: string },
) {
  return payload.workspaceId === workspaceId ? "read" : undefined;
}

/** A native archive removes the chat from the chat list. */
function nativeArchived(
  payload: { workspaceId: string; removed: string[] },
  { workspaceId }: { workspaceId: string },
) {
  return payload.workspaceId === workspaceId && payload.removed.length
    ? "read"
    : undefined;
}

/**
 * The server announces an archive a device's chat sync changed (a chat
 * archived or restored in its native app) as workspace data of both the
 * chat and the session lists, like an archive in Foundry.
 */
function archiveSynced(
  payload: { workspaceId: string; resources?: string[] },
  workspaceId: string | undefined,
): "read" | undefined {
  return payload.workspaceId === workspaceId &&
    payload.resources?.includes("chats") &&
    payload.resources.includes("agentSessions")
    ? "read"
    : undefined;
}

/** How often a failed archive read is read again (the archive's old poll). */
const archiveFailedPollMs = 15_000;

/** How many chats a workspace's archive holds. */
export const archivedChatCount = defineLiveResource<
  number,
  { workspaceId: string }
>({
  name: "archivedChatCount",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: ({ workspaceId }, signal) =>
    getArchivedChatCount(workspaceId, { signal }),
  changedBy: {
    chat_layout_changed: archiveMoved,
    chats_changed: nativeArchived,
    foundry_data_changed: (payload, { workspaceId }) =>
      archiveSynced(payload, workspaceId),
  },
  fallback: { failedPollMs: archiveFailedPollMs },
});

/**
 * Every archived chat of a workspace (large): read while the archive view is
 * shown, and held after it closes. Besides the archive itself, a device's
 * native archive results and archives change its rows (archiveSynced).
 */
export const archivedChats = defineLiveResource<
  { chats: ChatThread[]; sessions: AgentSession[] },
  { workspaceId: string }
>({
  name: "archivedChats",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: ({ workspaceId }, signal) => listArchivedChats(workspaceId, { signal }),
  changedBy: {
    chat_layout_changed: archiveMoved,
    chats_changed: nativeArchived,
    foundry_data_changed: (payload, { workspaceId }) =>
      archiveSynced(payload, workspaceId),
  },
  fallback: { failedPollMs: archiveFailedPollMs },
});

// The server's limit for one batch read.
const maxLinkBatch = 100;
let linkBatch:
  | Map<
      string,
      Array<{
        resolve: (link: SessionLink | null) => void;
        reject: (error: unknown) => void;
      }>
    >
  | undefined;

/** Reads the links asked for in one moment together, in batches. */
function readLink(id: string): Promise<SessionLink | null> {
  return new Promise((resolve, reject) => {
    if (!linkBatch) {
      linkBatch = new Map();
      setTimeout(flushLinks, 0);
    }
    const waiting = linkBatch.get(id) ?? [];
    waiting.push({ resolve, reject });
    linkBatch.set(id, waiting);
  });
}

function flushLinks(): void {
  const batch = linkBatch;
  linkBatch = undefined;
  if (!batch) return;
  const ids = [...batch.keys()];
  for (let start = 0; start < ids.length; start += maxLinkBatch) {
    const part = ids.slice(start, start + maxLinkBatch);
    getSessionLinks(part).then(
      ({ links, missing }) => {
        for (const id of part) {
          // Not viewable for this person, or gone: named nothing.
          const link = links[id] ?? (missing.includes(id) ? null : undefined);
          for (const waiting of batch.get(id) ?? [])
            if (link === undefined)
              waiting.reject(new Error(`No answer for session ${id}`));
            else waiting.resolve(link);
        }
      },
      (error: unknown) => {
        for (const id of part)
          for (const waiting of batch.get(id) ?? []) waiting.reject(error);
      },
    );
  }
}

const linkChanged = (session: AgentSession, { id }: { id: string }) =>
  session.id === id ? "read" : undefined;

/**
 * How the server names a session a chat links to (its title, workspace and
 * archive), or null when the person may not view it. Many chats name the
 * same session: one entry per session, read in batches, held a while after
 * the chat that showed it closes.
 */
export const sessionLink = defineLiveResource<
  SessionLink | null,
  { id: string }
>({
  name: "sessionLink",
  scope: "session",
  key: ({ id }) => id,
  read: ({ id }) => readLink(id),
  changedBy: {
    agent_session_created: linkChanged,
    agent_session_started: linkChanged,
    agent_session_blocked: linkChanged,
    agent_session_resumed: linkChanged,
    agent_session_completed: linkChanged,
    chat_titles_changed: (payload, { id }) =>
      (!payload.titles && !payload.removed) ||
      payload.titles?.some((title) => title.chatId === id) ||
      payload.removed?.includes(id)
        ? "read"
        : undefined,
    chat_layout_changed: () => "read",
    // Its archive changed on a device.
    foundry_data_changed: (payload, _, link) =>
      archiveSynced(payload, link?.workspaceId),
  },
  fallback: { failedPollMs: 15_000 },
  releaseMs: 10 * 60_000,
});

/**
 * How many deleted private chats of a workspace still wait for their device
 * to remove their files. A Done and the device's confirmation change the
 * workspace's data; a device coming back online removes them.
 */
export const sessionPurges = defineLiveResource<
  SessionPurgeSummary,
  { workspaceId: string }
>({
  name: "sessionPurges",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  // Nothing the caller may read there counts as nothing waiting: a refusal
  // is not retried on the failed-read interval.
  read: ({ workspaceId }, signal) =>
    getSessionPurges(workspaceId, { signal }).catch((reason: unknown) => {
      if (isNotFoundForCaller(reason)) return { pending: 0 };
      throw reason;
    }),
  changedBy: {
    foundry_data_changed: (payload, { workspaceId }) =>
      payload.workspaceId === "" || payload.workspaceId === workspaceId
        ? "read"
        : undefined,
    device_status_changed: (payload, { workspaceId }, data) =>
      payload.workspaceId === workspaceId &&
      payload.status === "connected" &&
      (data?.pending ?? 0) > 0
        ? "read"
        : undefined,
  },
  fallback: { failedPollMs: 60_000 },
});
