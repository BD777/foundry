import type { AssistantHomeUnread } from "@bd777/foundry-protocol";
import { getAssistantHomeUnread } from "../../api";
import { isAssistantSession } from "../../lib/assistant-session";
import { defineLiveResource } from "../define";

/**
 * Whether the assistant's home conversation holds an answer the person has
 * not seen (DEV-278). The server does not announce it yet: polled while
 * shown, and read when one of the assistant's own sessions completes in its
 * workspace. The tab title shows it, so announcements read in a hidden tab.
 */
export const assistantHomeUnread = defineLiveResource<
  AssistantHomeUnread,
  { assistantId: string; workspaceId?: string }
>({
  name: "assistantHomeUnread",
  scope: "account",
  key: ({ assistantId, workspaceId }) =>
    `${assistantId}\u0000${workspaceId ?? ""}`,
  read: ({ assistantId }, signal) =>
    getAssistantHomeUnread(assistantId, { signal }),
  changedBy: {
    agent_session_completed: (session, { workspaceId }) =>
      workspaceId !== undefined &&
      session.workspaceId === workspaceId &&
      isAssistantSession(session)
        ? "read"
        : undefined,
  },
  fallback: { pollMs: 10_000 },
  readWhenHidden: true,
});
