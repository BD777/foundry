import { useEffect, useRef } from "react";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import { markPersonalAgentItemSeen } from "../../api";
import { useDocumentVisible } from "../../live";

/**
 * Looking at an item's conversation marks its answers seen (DEV-419), as
 * the home conversation does (useAssistantHomeUnread): while it is on screen
 * and the tab is visible, an unread answer is marked once; one the
 * assistant gives later is marked when it arrives. `onSeen` shows the mark
 * at once; the server announces it for that item alone (assistantItemSeen),
 * so other views clear the item's mark without reading anything.
 */
export function useItemAnswerSeen(
  item: Pick<PersonalAgentItem, "id" | "answerAt" | "answerUnread">,
  viewing: boolean,
  onSeen?: (itemId: string) => void,
): void {
  const visible = useDocumentVisible();
  const seen = useRef(onSeen);
  seen.current = onSeen;
  // The answer this view last marked: an unchanged answer is not marked
  // again while the read that clears the flag is on its way.
  const marked = useRef("");
  const key = `${item.id}\n${item.answerAt ?? ""}`;
  useEffect(() => {
    if (!viewing || !visible || !item.answerUnread) return;
    if (marked.current === key) return;
    marked.current = key;
    seen.current?.(item.id);
    markPersonalAgentItemSeen(undefined, item.id).catch(() => {
      // A failed mark is tried again when the answer or the view changes.
      if (marked.current === key) marked.current = "";
    });
  }, [item.id, item.answerUnread, key, viewing, visible]);
}
