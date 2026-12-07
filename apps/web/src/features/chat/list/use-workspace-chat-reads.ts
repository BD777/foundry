import { useEffect, useRef, useState } from "react";
import {
  listWorkspaceChatReads,
  workspaceChatReadChanged,
  updateWorkspaceChatRead,
  type WorkspaceChatRead,
} from "../../../api";

export function useWorkspaceChatReads(workspaceId: string, active: boolean) {
  const [state, setState] = useState<{
    workspaceId: string;
    reads: Record<string, WorkspaceChatRead>;
  }>();
  useEffect(() => {
    if (!active || !workspaceId) return;
    let reading: AbortController | undefined;
    const refresh = () => {
      reading?.abort();
      const current = new AbortController();
      reading = current;
      listWorkspaceChatReads(workspaceId, { signal: current.signal })
        .then((reads) => {
          if (!current.signal.aborted) setState({ workspaceId, reads });
        })
        .catch(() => {});
    };
    const refreshVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    refreshVisible();
    const poll = window.setInterval(refreshVisible, 20_000);
    window.addEventListener(workspaceChatReadChanged, refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      reading?.abort();
      window.clearInterval(poll);
      window.removeEventListener(workspaceChatReadChanged, refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [active, workspaceId]);
  return state?.workspaceId === workspaceId ? state.reads : undefined;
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
