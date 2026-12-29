import { useEffect } from "react";
import { setDocumentChat } from "../../lib/document-title";

/**
 * The tab names the open chat (`title`, empty for none) and marks it while
 * it waits on child sessions, runs, or still works in the background. A chat
 * beside another does not own the tab (`owner` false).
 */
export function useChatDocumentTitle(
  owner: boolean,
  title: string,
  running: boolean,
  background: boolean,
  waitingChildCount = 0,
): void {
  useEffect(() => {
    if (!owner) return;
    setDocumentChat(
      title ? { title, running, background, waitingChildCount } : undefined,
    );
  }, [owner, title, running, background, waitingChildCount]);
  useEffect(
    () => (owner ? () => setDocumentChat(undefined) : undefined),
    [owner],
  );
}
