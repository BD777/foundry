import type { SessionWork } from "@bd777/foundry-protocol";
import type { ChatUpdateTime } from "../chat-time";
import type { ChatListItem } from "../chat-surface-types";
import { isSidebarWork } from "./chat-work-state";

/**
 * Where a child session stands for the person, most pressing first. The
 * order is the list's order.
 */
export const childChatStates = [
  "needs_you",
  "failed",
  "asking",
  "running",
  "unread",
  "waiting_device",
  "idle",
] as const;
export type ChildChatState = (typeof childChatStates)[number];

/** A session the open chat started, as the chat's child list shows it. */
export interface ChildChat {
  /** Its row in the session's work: what a reveal request names. */
  workId: string;
  sessionId: string;
  workspaceId: string;
  title: string;
  state: ChildChatState;
  /** Its turn is not over: it runs, waits for an answer or for its device. */
  active: boolean;
  updateTime?: ChatUpdateTime;
  work: SessionWork;
}

/** The session a work item stands for, when it is a child of the chat. */
export function childSessionOf(item: SessionWork): string {
  return item.kind === "agent" && item.source === "foundry"
    ? (item.sourceId ?? "")
    : "";
}

function childState(work: SessionWork, row?: ChatListItem): ChildChatState {
  if (row?.pendingCount) return "needs_you";
  switch (row?.status) {
    case "blocked":
      return "asking";
    case "processing":
      return "running";
    case "waiting":
      return "waiting_device";
    case "failed":
      return "failed";
    case "unread":
      return "unread";
    case "idle":
      return "idle";
    case undefined:
      break;
  }
  // Not in the chat list (another project's, or an old one): its work row
  // still says whether it runs.
  if (work.observation.status === "running") return "running";
  return work.observation.status === "failed" ? "failed" : "idle";
}

/**
 * The chat's child sessions in the order they matter: what waits for the
 * person, what went wrong, what runs, what has a new answer, then the rest,
 * each by its latest activity.
 */
export function childChats(
  items: readonly SessionWork[],
  chats: readonly ChatListItem[],
): ChildChat[] {
  const rows = new Map(
    chats.flatMap((chat) => [
      [chat.id, chat] as const,
      [chat.foundrySessionId, chat] as const,
    ]),
  );
  const seen = new Set<string>();
  const children = items.flatMap((work): (ChildChat & { at: string })[] => {
    const sessionId = childSessionOf(work);
    if (!sessionId || seen.has(sessionId) || !isSidebarWork(work)) return [];
    seen.add(sessionId);
    const row = rows.get(sessionId);
    return [
      {
        workId: work.id,
        sessionId,
        workspaceId: work.workspaceId,
        title: row?.title || work.title,
        state: childState(work, row),
        active: row
          ? ["blocked", "processing", "waiting"].includes(row.status)
          : work.observation.status === "running",
        updateTime: row?.updateTime,
        work,
        at: row?.activityAt ?? work.observation.endedAt ?? work.updatedAt,
      },
    ];
  });
  return children
    .sort(
      (left, right) =>
        childChatStates.indexOf(left.state) -
          childChatStates.indexOf(right.state) ||
        right.at.localeCompare(left.at),
    )
    .map(({ at: _at, ...child }) => child);
}

/** The idle rows a list keeps in view; the older ones fold. */
const idleShown = 4;

/** What the list shows, and the quiet older children behind its fold. */
export function childChatGroups(
  children: readonly ChildChat[],
  keep: ReadonlySet<string> = new Set(),
): { shown: ChildChat[]; folded: ChildChat[] } {
  let idle = 0;
  const shown: ChildChat[] = [];
  const folded: ChildChat[] = [];
  for (const child of children) {
    if (child.state === "idle" && !keep.has(child.workId)) {
      idle += 1;
      if (idle > idleShown) {
        folded.push(child);
        continue;
      }
    }
    shown.push(child);
  }
  return { shown, folded };
}
