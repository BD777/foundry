import type {
  AgentSessionInputSource,
  PersonalAgentInboxEntry,
  PersonalAgentItem,
  PersonalAgentTask,
} from "@bd777/foundry-protocol";
import { startedOnHome } from "../../lib/home-questions";
import { activityHelper, sessionStatus } from "./item-activity";
import { isFactInput } from "./item-reports";

// What the Assistant home shows of work under way and of what will reach the
// person there (PA-40), from structured facts only: items' activity, the
// assistant's helper tasks, the conversation's lines and inbox, and the
// person's open requests. Nothing here reads prose.

/** The inbox channel of the person's messages on the Assistant home. */
const homeInboxChannel = "web";

type CountedItem = Pick<
  PersonalAgentItem,
  "id" | "status" | "owner" | "archivedAt" | "activity"
>;

/**
 * Helpers of the home conversation that work on no item: started by one of
 * the home's sessions and still under way (queued, running or blocked, as
 * the side card counts them).
 */
export function homeHelperTasks<T extends PersonalAgentTask>(
  tasks: readonly T[],
  homeSessionIds: ReadonlySet<string>,
): T[] {
  return tasks.filter(
    (task) =>
      !task.itemId &&
      homeSessionIds.has(task.conversationSessionId) &&
      sessionStatus(task.status).active,
  );
}

/**
 * How much delegated work the home follows now: the assistant's open items
 * it works on (not the person's own) whose activity is running, each once,
 * and the home's own running helpers that work on no item.
 */
export function followingCount({
  items,
  tasks,
  homeSessionIds,
}: {
  items: readonly CountedItem[];
  tasks: readonly PersonalAgentTask[];
  homeSessionIds: ReadonlySet<string>;
}): number {
  const running = new Set<string>();
  for (const item of items)
    if (
      item.status === "open" &&
      item.owner !== "person" &&
      !item.archivedAt &&
      item.activity?.tier === "running"
    )
      running.add(item.id);
  return running.size + homeHelperTasks(tasks, homeSessionIds).length;
}

/** What runs on an item now, as its card names it. */
export interface ItemRunning {
  /**
   * Who runs: a helper session, the conversation that holds the item, a
   * step being dispatched, or the assistant answering one of its requests.
   */
  kind: "helper" | "holder" | "dispatching" | "answering";
  /** The running helper's title, when it has one. */
  title?: string;
  /** The running session, when the activity names one. */
  sessionId?: string;
  /** When it began, when known. */
  since?: string;
}

/**
 * What runs on an item whose activity is running: the helper its activity
 * names (its title from the item's helpers, else the assistant's tasks), or
 * the conversation that holds it, a dispatch, the assistant answering.
 * Undefined when nothing runs.
 */
export function itemRunning(
  item: Pick<
    PersonalAgentItem,
    "status" | "activity" | "helpers" | "holderSessionId"
  >,
  tasks: readonly Pick<PersonalAgentTask, "sessionId" | "title">[] = [],
): ItemRunning | undefined {
  const activity = item.activity;
  if (item.status !== "open" || activity?.tier !== "running") return undefined;
  const sessionId = activity.sessionId;
  const kind: ItemRunning["kind"] =
    activity.reason === "dispatching"
      ? "dispatching"
      : activity.reason === "assistant_answering"
        ? "answering"
        : activity.reason === "holder_running" ||
            (sessionId !== undefined && sessionId === item.holderSessionId)
          ? "holder"
          : "helper";
  const title =
    kind === "helper"
      ? activityHelper(item)?.title?.trim() ||
        (sessionId
          ? tasks.find((task) => task.sessionId === sessionId)?.title.trim()
          : undefined)
      : undefined;
  return {
    kind,
    ...(title ? { title } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(activity.since ? { since: activity.since } : {}),
  };
}

interface PlacedLine {
  id: string;
  role: "person" | "assistant";
  at?: string;
  inputSource?: AgentSessionInputSource;
}

/**
 * The person's message each home helper came from: the last message the
 * person wrote in the helper's conversation session at or before the
 * helper was created. A helper with no such message shown is not placed.
 */
export function helpersByMessage<T extends PersonalAgentTask>(
  tasks: readonly T[],
  lines: readonly PlacedLine[],
): Map<string, T[]> {
  const byMessage = new Map<string, T[]>();
  for (const task of tasks) {
    const created = Date.parse(task.createdAt);
    let source: PlacedLine | undefined;
    for (const line of lines) {
      if (
        line.role !== "person" ||
        isFactInput(line.inputSource) ||
        !line.id.startsWith(`${task.conversationSessionId}:`)
      )
        continue;
      const at = Date.parse(line.at ?? "");
      if (Number.isFinite(at) && Number.isFinite(created) && at <= created)
        source = line;
    }
    if (source)
      byMessage.set(source.id, [...(byMessage.get(source.id) ?? []), task]);
  }
  return byMessage;
}

/**
 * Whether what an open item the assistant works on reports reaches the
 * person here: it came from a message the person wrote on the home (the
 * home shows that message, and its inbox entry, when read, was sent on the
 * home and not in an item's conversation). This is where Foundry delivers
 * its reports, so the home may say so.
 */
export function reportsReachHome(
  item: Pick<
    PersonalAgentItem,
    | "status"
    | "owner"
    | "archivedAt"
    | "sourceSessionId"
    | "sourceInputId"
    | "origin"
  >,
  lines: readonly PlacedLine[],
  inbox: readonly Pick<
    PersonalAgentInboxEntry,
    "inputId" | "channel" | "itemId"
  >[],
): boolean {
  if (item.status !== "open" || item.owner === "person" || item.archivedAt)
    return false;
  if (!startedOnHome(item)) return false;
  const key = `${item.sourceSessionId}:${item.sourceInputId}`;
  const line = lines.find((entry) => entry.id === key);
  if (!line || line.role !== "person" || isFactInput(line.inputSource))
    return false;
  const entry = inbox.find((saved) => saved.inputId === item.sourceInputId);
  return !entry || (entry.channel === homeInboxChannel && !entry.itemId);
}
