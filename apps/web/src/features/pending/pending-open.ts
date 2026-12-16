import type { PendingItem } from "../../api";
import {
  navigateToAssistantSettings,
  navigateToChat,
  navigateToChatMessage,
  navigateToConnectors,
  navigateToIssue,
  navigateToItems,
  navigateToSkillLibrary,
} from "../../lib/in-app-navigation";
import { pendingPersonal } from "./pending-model";

/** Opens where an item was found: its message in the chat, or its Issue. */
export function openPendingItem(item: PendingItem): void {
  if (item.source === "bundle_update") navigateToSkillLibrary();
  else if (item.source === "message_channel")
    navigateToAssistantSettings("channels", item.assistantId);
  else if (pendingPersonal(item)) navigateToConnectors(item.rule ?? "");
  else if (item.issueId) navigateToIssue(item.issueId);
  else if (
    (item.source === "item_wait" ||
      item.source === "item_attention" ||
      item.source === "item_done" ||
      item.source === "reminder") &&
    item.itemId
  )
    // An item waiting on the person, in trouble, completed, or reminded
    // opens at that item.
    navigateToItems("", item.itemId);
  else if (item.source === "assistant_inbox" && item.sessionId)
    // A saved message's attempt is the assistant's conversation itself.
    navigateToChat(item.sessionId, item.sessionWorkspaceId ?? item.workspaceId);
  else if (item.sessionId)
    navigateToChatMessage(
      item.sessionId,
      item.sessionWorkspaceId ?? item.workspaceId,
      item.messageId,
    );
}
