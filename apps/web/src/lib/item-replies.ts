import type { PersonalAgentItem } from "@bd777/foundry-protocol";

/**
 * The item's conversation holds an answer the person has not looked at
 * (DEV-419). A Needs you request on the item already stands for that answer,
 * so then the item shows the request only.
 */
export function hasUnreadReply(
  item: Pick<PersonalAgentItem, "answerUnread" | "archivedAt" | "needsYou">,
): boolean {
  return (
    Boolean(item.answerUnread) &&
    !item.archivedAt &&
    !item.needsYou?.some((entry) => entry.source !== "notice")
  );
}
