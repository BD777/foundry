import { sessionSources, type AgentSession } from "@bd777/foundry-protocol";

/** The person's own conversation with the assistant, not its helpers. */
export function isAssistantSession(session: AgentSession): boolean {
  if (session.role) return session.role === "personal_agent";
  return (
    !session.parentSessionId &&
    !session.issueId &&
    (session.source === undefined || session.source === sessionSources.chat)
  );
}
