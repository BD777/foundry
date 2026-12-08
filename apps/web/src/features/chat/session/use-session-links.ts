import { useEffect, useMemo, useState } from "react";
import type { SessionLink } from "@bd777/foundry-protocol";
import { getSessionLinks } from "../../../api";
import type { NamedSessions } from "./chat-session-model";

// Many chats name the same parent. Share lookups, but refresh its title and
// archive state while it is displayed, including across workspace visits.
const named = new Map<string, SessionLink | null>();

/** What the lookups named so far: a link, null for one not shown, or absent. */
export function sessionLinkNamed(id: string): SessionLink | null | undefined {
  return named.get(id);
}
const checkedAt = new Map<string, number>();
const refreshInterval = 15000;
// The server's limit for one batch read.
const maxBatch = 100;
const lookups = new Map<string, Promise<void>>();

/** One request names a batch of sessions; the server says which it may not show. */
function readBatch(ids: string[]): Promise<void> {
  return getSessionLinks(ids)
    .then(({ links, missing }) => {
      const now = Date.now();
      for (const id of ids) {
        const link = links[id];
        if (link) {
          named.set(id, link);
        } else if (missing.includes(id)) {
          // Not viewable for this person, or gone: named nothing.
          named.set(id, null);
        } else {
          continue;
        }
        checkedAt.set(id, now);
      }
    })
    .catch(() => {
      // Any other failure is asked again by the next reader.
    })
    .finally(() => {
      for (const id of ids) lookups.delete(id);
    });
}

/** Looks up the ids no read is already fetching, in batches of the server's limit. */
export function lookUpSessionLinks(ids: readonly string[]): Promise<void> {
  const fresh = ids.filter((id) => !lookups.has(id));
  for (let start = 0; start < fresh.length; start += maxBatch) {
    const batch = fresh.slice(start, start + maxBatch);
    const read = readBatch(batch);
    for (const id of batch) lookups.set(id, read);
  }
  const reads = ids
    .map((id) => lookups.get(id))
    .filter((read): read is Promise<void> => read !== undefined);
  return Promise.all(reads).then(() => undefined);
}

/**
 * The server's names for the sessions `ids` lists (chatSessionLink reads
 * them): refreshed periodically, as the person may view it.
 */
export function useSessionLinks(ids: readonly string[]): NamedSessions {
  const key = ids.join("\n");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const linkedIds = key ? key.split("\n") : [];
    if (!linkedIds.length) return;
    let cancelled = false;
    const refresh = (force = false) => {
      const stale = linkedIds.filter(
        (id) =>
          force ||
          !named.has(id) ||
          Date.now() - (checkedAt.get(id) ?? 0) >= refreshInterval,
      );
      if (!stale.length) return;
      void lookUpSessionLinks(stale).then(() => {
        if (!cancelled) setVersion((value) => value + 1);
      });
    };
    refresh();
    const timer = window.setInterval(() => refresh(true), refreshInterval);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [key]);
  return useMemo(() => {
    const result = new Map<string, SessionLink | null>();
    for (const id of key ? key.split("\n") : []) {
      const link = named.get(id);
      if (link !== undefined) result.set(id, link);
    }
    return result;
    // A new version: a lookup finished.
  }, [key, version]);
}
