import type {
  AgentSession,
  AssistantHomeUnread,
  ConversationBreak,
  MessageChannelList,
  PersonalAgentInboxEntry,
  PersonalAgentOperationSummary,
  PersonalAgentItem,
  PersonalAgentItemDetail,
  ItemSessionModelHistory,
  PersonalAgentItemList,
  PersonalAgentOverview,
  PersonalAgentProposal,
  PersonalAgentTask,
} from "@bd777/foundry-protocol";
import {
  fillPersonalAgentTimezone,
  getAssistantHomeUnread,
  getPersonalAgent,
  getPersonalAgentItem,
  listConversationBreaks,
  listItemConversationSessions,
  listMessageChannels,
  listPersonalAgentInbox,
  listPersonalAgentItems,
  listPersonalAgentOperations,
  listPersonalAgentProposals,
  listPersonalAgentSessions,
  listPersonalAgentTasks,
  type PersonalAgentItemsQuery,
} from "../../api";
import { browserTimezone } from "../../lib/browser-timezone";
import { isAssistantSession } from "../../lib/assistant-session";
import { defineLiveResource, type LiveChangedBy } from "../define";

/**
 * Whether the assistant's home conversation holds an answer the person has
 * not seen (DEV-278). The server announces it (account_data_changed), and
 * the assistant's own session completing in its workspace says the same.
 * The tab title shows it, so announcements read in a hidden tab.
 */
export const assistantHomeUnread = defineLiveResource<
  AssistantHomeUnread,
  { assistantId: string; workspaceId?: string }
>({
  name: "assistantHomeUnread",
  scope: "account",
  key: ({ assistantId, workspaceId }) =>
    `${assistantId}\u0000${workspaceId ?? ""}`,
  read: ({ assistantId }, signal) =>
    getAssistantHomeUnread(assistantId, { signal }),
  changedBy: {
    account_data_changed: ({ resources }) =>
      resources.includes("assistantUnread") ? "read" : undefined,
    agent_session_completed: (session, { workspaceId }) =>
      workspaceId !== undefined &&
      session.workspaceId === workspaceId &&
      isAssistantSession(session)
        ? "read"
        : undefined,
  },
  readWhenHidden: true,
});

/** How long the events of one burst are gathered into one read. */
const assistantReadDelayMs = 400;

/**
 * A helper session of the assistant (it was started by another session): its
 * start, block, resume and end change what an item, a task or the assistant's
 * home shows. A person's own chat, which has no parent, does not.
 */
const isHelperSession = (session: AgentSession): boolean =>
  Boolean(session.parentSessionId);

/** The sessions an item names: the one holding it and its helpers. */
function itemSessions(items: readonly PersonalAgentItem[]): Set<string> {
  const sessions = new Set<string>();
  for (const item of items) {
    if (item.holderSessionId) sessions.add(item.holderSessionId);
    for (const helper of item.helpers) sessions.add(helper.sessionId);
  }
  return sessions;
}

/**
 * Start, block, resume and end of the sessions `concerns` names: the one
 * change of an entry that no account event announces.
 */
function sessionLifecycle<T, P>(
  concerns: (
    session: AgentSession,
    params: P,
    current: T | undefined,
  ) => boolean,
): LiveChangedBy<T, P> {
  const change = (session: AgentSession, params: P, current: T | undefined) =>
    concerns(session, params, current) ? ("read" as const) : undefined;
  return {
    agent_session_created: change,
    agent_session_started: change,
    agent_session_blocked: change,
    agent_session_resumed: change,
    agent_session_completed: change,
  };
}

/**
 * What changes items and what they show: the server announces every write
 * of an item; a helper session starting or ending changes what its row
 * derives (helper state, what waits on the person), and so does a session
 * the rows already name.
 */
function itemsChangedBy<T, P>(
  itemsOf: (data: T | undefined) => readonly PersonalAgentItem[],
  withItems: (
    data: T,
    update: (item: PersonalAgentItem) => PersonalAgentItem,
  ) => T,
): LiveChangedBy<T, P> {
  return {
    // A row also derives what waits on the person (a pending item) and its
    // helper tasks: the server announces those writes as well. The person
    // seeing an item's answers changes only that item's unread mark, which
    // the event carries: nothing is read for it.
    account_data_changed: ({ resources, itemIds }) => {
      if (
        resources.includes("assistantItems") ||
        resources.includes("pendingItems")
      )
        return "read";
      if (!resources.includes("assistantItemSeen") || !itemIds?.length)
        return undefined;
      const seen = new Set(itemIds);
      return {
        apply: (current: T) =>
          withItems(current, (item) =>
            seen.has(item.id) ? itemSeen(item) : item,
          ),
      };
    },
    ...sessionLifecycle<T, P>(
      (session, _, current) =>
        isHelperSession(session) ||
        itemSessions(itemsOf(current)).has(session.id),
    ),
  };
}

/** The item once the person saw its answers: none is unread. */
export function itemSeen(item: PersonalAgentItem): PersonalAgentItem {
  return item.answerUnread ? { ...item, answerUnread: false } : item;
}

/** A page of items with `update` applied to each. */
export function withListItems(
  list: PersonalAgentItemList,
  update: (item: PersonalAgentItem) => PersonalAgentItem,
): PersonalAgentItemList {
  return { ...list, items: list.items.map(update) };
}

/** How many items one page of the paged list asks for. */
export const assistantItemsPageSize = 50;

export interface AssistantItemsParams {
  /** Undefined: the person's ledger across their assistants. */
  assistantId?: string;
  query: PersonalAgentItemsQuery;
}

/**
 * One read of the person's items for `query`, for a view that asks for them
 * by its own action (a search as the person types) and does not keep them.
 */
export function readAssistantItems(
  assistantId: string | undefined,
  query: PersonalAgentItemsQuery,
  signal?: AbortSignal,
): Promise<PersonalAgentItemList> {
  return listPersonalAgentItems(assistantId, query, { signal });
}

/** One page of items from `offset`, the size of the paged list's pages. */
export function readAssistantItemsPage(
  { assistantId, query }: AssistantItemsParams,
  offset: number,
  signal?: AbortSignal,
): Promise<PersonalAgentItemList> {
  return readAssistantItems(
    assistantId,
    { ...query, limit: assistantItemsPageSize, offset },
    signal,
  );
}

/**
 * One read of an item with its timeline, or of a page of one helper's model
 * history (`history`): the person's action, not kept current.
 */
export function readAssistantItem(
  assistantId: string | undefined,
  itemId: string,
  history?: { sessionId: string; offset: number },
): Promise<PersonalAgentItemDetail> {
  return getPersonalAgentItem(assistantId, itemId, history);
}

/**
 * The person's items for one query: the page the query asks for (its own
 * limit and offset). Entries of equal queries are one, wherever they show.
 */
export const assistantItems = defineLiveResource<
  PersonalAgentItemList,
  AssistantItemsParams
>({
  name: "assistantItems",
  scope: "account",
  read: ({ assistantId, query }, signal) =>
    readAssistantItems(assistantId, query, signal),
  changedBy: itemsChangedBy((list) => list?.items ?? [], withListItems),
  readDelayMs: assistantReadDelayMs,
});

/**
 * The person's items as pages, each starting where the one before says: a
 * read again reads as many pages as are held, so the list stays whole while
 * its rows move. The page after the last held is added by the view
 * (readAssistantItemsPage, written with useLiveMutation).
 */
export const assistantItemPages = defineLiveResource<
  PersonalAgentItemList[],
  AssistantItemsParams
>({
  name: "assistantItemPages",
  scope: "account",
  read: async (params, signal, current) => {
    const keep = Math.max(1, current?.length ?? 1);
    const pages: PersonalAgentItemList[] = [];
    let offset: number | undefined = 0;
    do {
      const page = await readAssistantItemsPage(params, offset, signal);
      pages.push(page);
      offset = page.nextOffset;
    } while (offset !== undefined && pages.length < keep);
    return pages;
  },
  changedBy: itemsChangedBy(
    (pages) => pages?.flatMap((page) => page.items) ?? [],
    (pages, update) => pages.map((page) => withListItems(page, update)),
  ),
  readDelayMs: assistantReadDelayMs,
});

/**
 * One item with its timeline. Besides the item's own writes, what its
 * holder and helpers do is part of what it shows: their events read it again
 * (a streaming turn reads at most once per burst).
 */
export const assistantItemDetail = defineLiveResource<
  PersonalAgentItemDetail,
  { assistantId?: string; itemId: string }
>({
  name: "assistantItemDetail",
  scope: "account",
  read: ({ assistantId, itemId }) => getPersonalAgentItem(assistantId, itemId),
  changedBy: {
    ...itemsChangedBy<PersonalAgentItemDetail, unknown>(
      (detail) => (detail ? [detail.item] : []),
      (detail, update) => ({ ...detail, item: update(detail.item) }),
    ),
    agent_session_event: ({ sessionId }, _, detail) =>
      detail && itemSessions([detail.item]).has(sessionId) ? "read" : undefined,
  },
  readDelayMs: assistantReadDelayMs,
});

/**
 * The model history of an item's helpers (which model each ran on, and
 * when it changed): read when the panel showing it opens, and again when
 * the item changes.
 */
export const assistantItemModelHistory = defineLiveResource<
  ItemSessionModelHistory[],
  { assistantId?: string; itemId: string }
>({
  name: "assistantItemModelHistory",
  scope: "account",
  read: async ({ assistantId, itemId }) =>
    (await getPersonalAgentItem(assistantId, itemId, "all")).modelHistory ?? [],
  changedBy: {
    account_data_changed: ({ resources }) =>
      resources.includes("assistantItems") ? "read" : undefined,
  },
  readDelayMs: assistantReadDelayMs,
});

/** The assistant: its state, offered this browser's time zone once per page. */
const timezoneOffered = new Set<string>();

async function readOverview(
  assistantId: string | undefined,
): Promise<PersonalAgentOverview> {
  const overview = await getPersonalAgent(assistantId);
  const zone = browserTimezone();
  const offered = assistantId ?? "";
  if (!overview.agent || overview.agent.settings.timezone || !zone)
    return overview;
  if (timezoneOffered.has(offered)) return overview;
  timezoneOffered.add(offered);
  try {
    return {
      ...overview,
      agent: await fillPersonalAgentTimezone(assistantId, zone),
    };
  } catch (error) {
    console.warn("assistant time zone not saved", error);
    return overview;
  }
}

/**
 * The assistant's overview: read again when a session of its home workspace
 * or a helper session starts or ends.
 */
export const assistantOverview = defineLiveResource<
  PersonalAgentOverview,
  { assistantId?: string }
>({
  name: "assistantOverview",
  scope: "account",
  read: ({ assistantId }) => readOverview(assistantId),
  changedBy: sessionLifecycle<PersonalAgentOverview, { assistantId?: string }>(
    (session, _, overview) =>
      (overview?.agent !== undefined &&
        session.workspaceId === overview.agent.workspaceId) ||
      isHelperSession(session),
  ),
  readDelayMs: assistantReadDelayMs,
});

/** The proposals waiting for the person and the work the assistant follows. */
export interface AssistantWork {
  proposals: PersonalAgentProposal[];
  tasks: PersonalAgentTask[];
}

/**
 * The assistant's proposals and tasks, for its home workspace: read again
 * when a session of that workspace, one a task names or a helper session
 * starts or ends.
 */
export const assistantWork = defineLiveResource<
  AssistantWork,
  { assistantId?: string; workspaceId: string }
>({
  name: "assistantWork",
  scope: "account",
  read: async ({ assistantId }) => {
    const [proposals, tasks] = await Promise.all([
      listPersonalAgentProposals(assistantId),
      listPersonalAgentTasks(assistantId),
    ]);
    return { proposals, tasks };
  },
  changedBy: sessionLifecycle<
    AssistantWork,
    { assistantId?: string; workspaceId: string }
  >(
    (session, { workspaceId }, work) =>
      (workspaceId !== "" && session.workspaceId === workspaceId) ||
      isHelperSession(session) ||
      Boolean(work?.tasks.some((task) => task.sessionId === session.id)),
  ),
  readDelayMs: assistantReadDelayMs,
});

/** How long a failed conversation read waits before it is made again (DEV-287). */
export const failedReadRetryMs = 5000;

/**
 * The person's messages to the assistant (home, or one item's). The
 * conversation reads them with its index; a failed read is read again on the
 * conversation's rhythm.
 */
export const assistantInbox = defineLiveResource<
  PersonalAgentInboxEntry[],
  { assistantId?: string; itemId?: string }
>({
  name: "assistantInbox",
  scope: "account",
  read: ({ assistantId, itemId }) =>
    listPersonalAgentInbox(assistantId, itemId),
  changedBy: {
    account_data_changed: (payload) =>
      payload.resources.includes("assistantInbox") ? "read" : undefined,
  },
  fallback: { failedPollMs: failedReadRetryMs },
});

/**
 * Where the assistant's conversations went on in a fresh context, and why
 * (DEV-336): kept per assistant for every conversation shown (home and
 * items), read again when one of its sessions starts or ends (a session
 * takes up the break asked for before it).
 */
export const assistantConversationBreaks = defineLiveResource<
  ConversationBreak[],
  { assistantId?: string }
>({
  name: "assistantConversationBreaks",
  scope: "account",
  read: ({ assistantId }) => listConversationBreaks(assistantId),
  changedBy: {
    agent_session_created: (session) =>
      isAssistantSession(session) ? "read" : undefined,
    agent_session_completed: (session) =>
      isAssistantSession(session) ? "read" : undefined,
  },
  readDelayMs: assistantReadDelayMs,
});

/** The assistant's runs, as lists show them. */
export const assistantOperations = defineLiveResource<
  PersonalAgentOperationSummary[],
  { assistantId?: string }
>({
  name: "assistantOperations",
  scope: "account",
  read: ({ assistantId }) => listPersonalAgentOperations(assistantId),
  changedBy: {
    account_data_changed: (payload) =>
      payload.resources.includes("assistantOperations") ? "read" : undefined,
  },
});

/**
 * Which sessions make up the assistant's conversation: every session of its
 * projects (the current one first, then those it lived in before), and the
 * server's indexes that sort them into an item's conversation or a message
 * channel's. The transcripts of the parts shown are read apart, in full.
 */
export interface AssistantConversationIndex {
  listed: AgentSession[];
  /** The ids of `listed`: sessions the indexes have sorted. */
  classified: ReadonlySet<string>;
  /** The sessions of item conversations (of `itemId`'s when given). */
  itemSessions: string[];
  /** Absent for an item's conversation. */
  channels?: MessageChannelList;
  /** The full reads after this index failed: it is read again shortly. */
  detailFailed?: boolean;
}

/**
 * The indexes that sort the sessions could not be read: no session may be
 * shown as the conversation's until they are (`cause` says why).
 */
export class ConversationMembershipError extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.reason = reason;
    this.name = "ConversationMembershipError";
  }
}

const conversationChanged = (
  session: AgentSession,
  { workspaceIds }: { workspaceIds: readonly string[] },
  index: AssistantConversationIndex | undefined,
) =>
  workspaceIds.includes(session.workspaceId) &&
  isAssistantSession(session) &&
  !session.channelOrigin &&
  !session.input?.channelOrigin &&
  // A session the indexes sorted already is followed on the stream.
  !index?.classified.has(session.id)
    ? "read"
    : undefined;

export const assistantConversationIndex = defineLiveResource<
  AssistantConversationIndex,
  {
    assistantId?: string;
    /** The current project first. */
    workspaceIds: readonly string[];
    itemId?: string;
    includeArchived: boolean;
  }
>({
  name: "assistantConversationIndex",
  scope: "account",
  async read({ assistantId, workspaceIds, itemId, includeArchived }) {
    const [home = "", ...former] = workspaceIds;
    const listed = (
      await Promise.all([
        listPersonalAgentSessions(home, includeArchived),
        // A project it left may be gone; its conversations go with it.
        ...former.map((id) =>
          listPersonalAgentSessions(id, includeArchived).catch(() => []),
        ),
      ])
    ).flat();
    // Read the indexes after the session list, so every session listed is
    // sorted by them.
    const [itemSessions, channels] = await Promise.all([
      listItemConversationSessions(assistantId, itemId),
      itemId ? undefined : listMessageChannels(assistantId),
    ]).catch((reason: unknown) => {
      throw new ConversationMembershipError(reason);
    });
    return {
      listed,
      classified: new Set(listed.map((session) => session.id)),
      itemSessions,
      channels,
    };
  },
  changedBy: {
    agent_session_created: conversationChanged,
    agent_session_started: conversationChanged,
    agent_session_blocked: conversationChanged,
    agent_session_resumed: conversationChanged,
    agent_session_completed: conversationChanged,
  },
  // A burst of lifecycle events in one moment is one read.
  readDelayMs: 1,
  // Reads queue behind one another; one that hangs is given up.
  timeoutMs: 30_000,
  // A page that could not read its conversation (the network was down,
  // the indexes were unavailable) reads it again by itself: after a short
  // outage the stream resumes without a resync, so nothing else would.
  fallback: {
    pollMs: (index, error) =>
      index === undefined ||
      index.detailFailed === true ||
      error instanceof ConversationMembershipError
        ? failedReadRetryMs
        : undefined,
  },
});
