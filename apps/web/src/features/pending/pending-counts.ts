import { useEffect, useSyncExternalStore } from "react";
import {
  getPendingCounts,
  type PendingCountsBody,
  type PendingItem,
} from "../../api";
import { issuesEnabled } from "../../lib/feature-flags";
import { pendingRequest } from "./pending-model";
import { usePendingReader } from "./pending-reader";

/**
 * What is open for the person, as the app shows it: the sidebar count, the
 * document title and each chat's count. A notice counts only as a notice.
 */
export interface PendingCounts {
  open: number;
  assistantOpen: number;
  noticeOpen: number;
  /** The person's open requests per chat (Issue questions are counted on the Issue). */
  bySession: Record<string, number>;
}

const noCounts: PendingCounts = {
  open: 0,
  assistantOpen: 0,
  noticeOpen: 0,
  bySession: {},
};

/** The counts of `items`: the one tally the list and the shell agree on. */
export function countPending(items: readonly PendingItem[]): PendingCounts {
  const bySession: Record<string, number> = {};
  const counts = { ...noCounts, bySession };
  for (const shown of items) {
    if (shown.state !== "open" || shown.connectorWrite?.groupHeld) continue;
    if (shown.handler === "assistant") {
      counts.assistantOpen += 1;
      continue;
    }
    if (!pendingRequest(shown)) {
      counts.noticeOpen += 1;
      continue;
    }
    counts.open += 1;
    if (shown.sessionId && !shown.issueId)
      bySession[shown.sessionId] = (bySession[shown.sessionId] ?? 0) + 1;
  }
  return counts;
}

/** The Server's counts as the app shows them: without Issues while they are off. */
function countsOf(body: PendingCountsBody): PendingCounts {
  return {
    open: body.open - (issuesEnabled ? 0 : body.issueOpen),
    assistantOpen: body.assistantOpen,
    noticeOpen: body.noticeOpen,
    bySession: body.bySession,
  };
}

let current: PendingCounts | undefined;
const listeners = new Set<() => void>();

function same(a: PendingCounts | undefined, b: PendingCounts | undefined) {
  if (!a || !b) return a === b;
  const keys = Object.keys(a.bySession);
  return (
    a.open === b.open &&
    a.assistantOpen === b.assistantOpen &&
    a.noticeOpen === b.noticeOpen &&
    keys.length === Object.keys(b.bySession).length &&
    keys.every((key) => a.bySession[key] === b.bySession[key])
  );
}

function setCounts(next: PendingCounts | undefined) {
  if (same(current, next)) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

/** Counts read from the whole inbox: a list that holds all of it publishes them. */
export function publishPendingCounts(counts: PendingCounts): void {
  setCounts(counts);
}

/**
 * An answer the person just gave changed one item: the counts follow it at
 * once, before the read that confirms it.
 */
export function changePendingCounts(
  before: PendingItem,
  after: PendingItem,
): void {
  if (!current) return;
  const [was, now] = [countPending([before]), countPending([after])];
  const bySession = { ...current.bySession };
  for (const id of new Set([
    ...Object.keys(was.bySession),
    ...Object.keys(now.bySession),
  ])) {
    const next =
      (bySession[id] ?? 0) -
      (was.bySession[id] ?? 0) +
      (now.bySession[id] ?? 0);
    if (next > 0) bySession[id] = next;
    else delete bySession[id];
  }
  setCounts({
    open: Math.max(0, current.open - was.open + now.open),
    assistantOpen: Math.max(
      0,
      current.assistantOpen - was.assistantOpen + now.assistantOpen,
    ),
    noticeOpen: Math.max(
      0,
      current.noticeOpen - was.noticeOpen + now.noticeOpen,
    ),
    bySession,
  });
}

/** How many mounted lists hold the whole inbox and publish its counts. */
let countingLists = 0;

/**
 * Marks the calling list as one that holds the whole inbox: while it is
 * mounted, each of its reads publishes the counts, so the shell does not read
 * them again.
 */
export function useCountingList(counting: boolean): void {
  useEffect(() => {
    if (!counting) return;
    countingLists += 1;
    return () => {
      countingLists -= 1;
    };
  }, [counting]);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The app's pending counts, read when the app opens, every 20 s while the tab
 * is visible, when it comes back, and whenever something asks (refreshPending).
 * Mount it once, in the shell.
 */
export function usePendingCounts(enabled = true): PendingCounts | undefined {
  usePendingReader({
    key: "counts",
    enabled,
    idle: () => countingLists > 0,
    onValue: setCounts,
    read: (signal) => getPendingCounts({ signal }).then(countsOf),
  });
  useEffect(() => () => setCounts(undefined), []);
  return useSyncExternalStore(subscribe, () => current);
}

/** The open requests of one chat, as the shell counts them. */
export function usePendingCountOf(sessionId: string): number {
  return useSyncExternalStore(
    subscribe,
    () => current?.bySession[sessionId] ?? 0,
  );
}
