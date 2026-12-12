import { useMemo } from "react";
import type { SessionLink } from "@bd777/foundry-protocol";
import { sessionLink, useLiveEach } from "../../../live";
import type { NamedSessions } from "./chat-session-model";

/**
 * The server's names for the sessions `ids` lists (chatSessionLink reads
 * them), kept current by live/ (sessionLink): many chats name the same
 * session, so each is read once, in batches, and held across chats.
 */
export function useSessionLinks(ids: readonly string[]): NamedSessions {
  const params = useMemo(() => ids.map((id) => ({ id })), [ids]);
  const links = useLiveEach(sessionLink, params);
  return useMemo(() => {
    const result = new Map<string, SessionLink | null>();
    links.forEach(({ data }, index) => {
      if (data !== undefined) result.set(ids[index]!, data);
    });
    return result;
  }, [ids, links]);
}
