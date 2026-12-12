import { useEffect } from "react";
import { markAssistantHomeSeen } from "../../api";
import {
  assistantHomeUnread,
  useDocumentVisible,
  useLive,
  useLiveMutation,
} from "../../live";

/**
 * Whether the assistant's home conversation holds an answer the person has
 * not seen (DEV-278). The marker follows the person's last view: while the
 * home conversation is on screen and the tab is visible, its answers are
 * marked seen and no marker shows. The sidebar and the tab title read it.
 */
export function useAssistantHomeUnread(
  assistantId: string | undefined,
  workspaceId: string | undefined,
  viewing: boolean,
): boolean {
  const params = { assistantId: assistantId ?? "", workspaceId };
  const { data } = useLive(assistantHomeUnread, params, {
    enabled: Boolean(assistantId),
  });
  const setUnread = useLiveMutation(assistantHomeUnread, params);
  const visible = useDocumentVisible();
  const unread = data?.unread ?? false;

  // Looking at the conversation marks what it holds seen; an answer recorded
  // after this read stays unseen until the person looks again.
  useEffect(() => {
    if (!assistantId || !viewing || !visible || !unread) return;
    markAssistantHomeSeen(assistantId).then(
      (state) => setUnread(() => state),
      () => undefined,
    );
  }, [assistantId, viewing, visible, unread, setUnread]);

  return viewing && visible ? false : unread;
}
