import { useCallback, useMemo } from "react";
import type { PendingCountsBody, PendingItem, PendingTally } from "../../api";
import { liveStore, pendingCounts, useLive, useLiveMutation } from "../../live";
import { issuesEnabled } from "../../lib/feature-flags";
import { pendingRequest } from "./pending-model";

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
export function countsOf(
  body: PendingCountsBody,
  withIssues = issuesEnabled,
): PendingCounts {
  const { open, assistantOpen, noticeOpen, bySession } = withIssues
    ? body
    : body.withoutIssues;
  return { open, assistantOpen, noticeOpen, bySession };
}

/** `tally` with `was` replaced by `now`. */
function shifted(
  tally: PendingTally,
  was: PendingCounts,
  now: PendingCounts,
): PendingTally {
  const bySession = { ...tally.bySession };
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
  return {
    open: Math.max(0, tally.open - was.open + now.open),
    assistantOpen: Math.max(
      0,
      tally.assistantOpen - was.assistantOpen + now.assistantOpen,
    ),
    noticeOpen: Math.max(0, tally.noticeOpen - was.noticeOpen + now.noticeOpen),
    bySession,
  };
}

/** One item's change to the Server's counts: before → after. */
export function changedCounts(
  body: PendingCountsBody,
  before: PendingItem,
  after: PendingItem,
): PendingCountsBody {
  const [was, now] = [countPending([before]), countPending([after])];
  const outsideIssues = (counts: PendingCounts, item: PendingItem) =>
    item.issueId ? noCounts : counts;
  return {
    ...shifted(body, was, now),
    withoutIssues: shifted(
      body.withoutIssues,
      outsideIssues(was, before),
      outsideIssues(now, after),
    ),
  };
}

/** How many reads of the counts have answered so far (see useChangePendingCounts). */
export function pendingCountsReads(): number {
  return liveStore.snapshot(pendingCounts, undefined).reads;
}

/**
 * An answer the person just gave changed one item: the counts follow it at
 * once, before the announcement of the change is read. `readsBefore` is
 * pendingCountsReads() when the action started: a read that answered since
 * may already count the change (the server announces it before the action's
 * own answer arrives), and the read of that announcement brings the counts
 * after it in any case, so the change is not applied twice.
 */
export function useChangePendingCounts(): (
  before: PendingItem,
  after: PendingItem,
  readsBefore: number,
) => void {
  const change = useLiveMutation(pendingCounts, undefined);
  return useCallback(
    (before, after, readsBefore) => {
      const { data, reads } = liveStore.snapshot(pendingCounts, undefined);
      // Before the first read there is nothing to adjust.
      if (data === undefined || reads !== readsBefore) return;
      change((body) => changedCounts(body!, before, after));
    },
    [change],
  );
}

/**
 * The app's pending counts (live/ pendingCounts: read when the app opens and
 * whenever the server announces a change of the person's items). Mount it
 * in the shell.
 */
export function usePendingCounts(enabled = true): PendingCounts | undefined {
  const { data } = useLive(pendingCounts, undefined, { enabled });
  return useMemo(() => data && countsOf(data), [data]);
}
