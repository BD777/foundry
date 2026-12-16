import type { PersonalAgentItem } from "@bd777/foundry-protocol";

/**
 * The item's conversation holds an answer the person has not looked at
 * (DEV-419), shown as the Chat list shows an unread reply: whether or not
 * work runs on the item. A request on the item (its activity, as the Server
 * decides it) already stands for that answer, so then the item shows the
 * request only.
 */
export function hasUnreadReply(
  item: Pick<PersonalAgentItem, "answerUnread" | "archivedAt" | "activity">,
): boolean {
  return (
    Boolean(item.answerUnread) &&
    !item.archivedAt &&
    item.activity?.reason !== "request"
  );
}
