import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import type { PendingItem } from "../api";

// Where an item's questions to the person are asked (PA-40): in the
// Assistant home conversation when the home started the item. The home
// shows them there; the Needs you page links to them there.

/**
 * An item the home conversation started (PA-40): added in a turn of an
 * assistant conversation (it names that turn's session and input), not from
 * a message channel and not by another item's conversation. Its questions
 * to the person are shown in the home conversation.
 */
export function startedOnHome(
  item: Pick<PersonalAgentItem, "sourceSessionId" | "sourceInputId" | "origin">,
): boolean {
  return (
    Boolean(item.sourceSessionId && item.sourceInputId) &&
    item.origin?.kind !== "channel" &&
    !item.origin?.fromItemId
  );
}

/**
 * The requests that ask the person something: a session's question or
 * approval, a connector write to allow, what an item waits on them for, and
 * the assistant's own question. Notes, notices and failures are not asked
 * (they reach the home as reports, or not at all).
 */
const asks = new Set<PendingItem["source"]>([
  "question",
  "needs_hands",
  "connector_write",
  "item_wait",
  "assistant_question",
]);

/**
 * The open questions and approvals of items the home started (PA-40): shown
 * in the home conversation at their time, with their answer controls.
 */
export function homeQuestions<
  T extends Pick<PendingItem, "itemId" | "state" | "source">,
>(entries: readonly T[], itemIds: ReadonlySet<string>): T[] {
  return entries.filter(
    (entry) =>
      entry.state === "open" &&
      Boolean(entry.itemId && itemIds.has(entry.itemId)) &&
      asks.has(entry.source),
  );
}

/** The home message id of a request shown there: a link's `?message=`. */
export function homeQuestionMessageId(entryId: string): string {
  return `pending:${entryId}`;
}
