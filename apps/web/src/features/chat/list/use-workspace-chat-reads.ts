import { useEffect, useRef } from "react";
import {
  updateWorkspaceChatRead,
  workspaceChatReadChanged,
} from "../../../api";
import { liveStore, useLive, workspaceChatReads } from "../../../live";

/**
 * What the person read of the workspace's chats (live/ workspaceChatReads),
 * while `active`. This tab's own writes read it at once; others' arrive as
 * the server announces them.
 */
export function useWorkspaceChatReads(workspaceId: string, active: boolean) {
  const enabled = active && Boolean(workspaceId);
  const { data } = useLive(workspaceChatReads, { workspaceId }, { enabled });
  useEffect(() => {
    if (!enabled) return;
    const reread = () =>
      void liveStore
        .refresh(workspaceChatReads, { workspaceId })
        .catch(() => undefined);
    window.addEventListener(workspaceChatReadChanged, reread);
    return () => window.removeEventListener(workspaceChatReadChanged, reread);
  }, [enabled, workspaceId]);
  return data;
}

// Record the visible conversation and the exact answer its transcript has
// loaded. An older tab can report an open without consuming a newer answer.
export function useOpenedWorkspaceChat(
  sessionId: string,
  revision: string,
  active: boolean,
) {
  const last = useRef<{ id: string; revision: string }>(undefined);
  useEffect(() => {
    if (!active || !sessionId) {
      last.current = undefined;
      return;
    }
    const open = () => {
      if (document.visibilityState !== "visible") {
        last.current = undefined;
        return;
      }
      const previous = last.current;
      if (
        previous?.id === sessionId &&
        (!revision || previous.revision === revision)
      )
        return;
      const current = { id: sessionId, revision };
      last.current = current;
      void updateWorkspaceChatRead(sessionId, {
        revision,
        open: previous?.id !== sessionId,
      }).catch(() => {
        if (last.current === current) last.current = undefined;
      });
    };
    open();
    document.addEventListener("visibilitychange", open);
    return () => document.removeEventListener("visibilitychange", open);
  }, [active, sessionId, revision]);
}
