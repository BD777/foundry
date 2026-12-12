import type { AccountDataChangedPayload } from "@bd777/foundry-protocol";
import {
  getPendingCounts,
  listPendingItems,
  type PendingCountsBody,
  type PendingItemList,
} from "../../api";
import { defineLiveResource } from "../define";

/**
 * How often what is open is read while shown even without an announcement:
 * an open item can expire, and the recently resolved window moves, with the
 * clock alone.
 */
const pendingClockMs = 60_000;

const pendingItemsChanged = (payload: AccountDataChangedPayload) =>
  payload.resources.includes("pendingItems") ? "read" : undefined;

/** The person's open items in numbers: the sidebar, the title, each chat. */
export const pendingCounts = defineLiveResource<PendingCountsBody>({
  name: "pendingCounts",
  scope: "account",
  read: (_, signal) => getPendingCounts({ signal }),
  changedBy: { account_data_changed: pendingItemsChanged },
  fallback: {
    pollMs: pendingClockMs,
    while: (counts) =>
      counts !== undefined &&
      counts.open + counts.assistantOpen + counts.noticeOpen > 0,
  },
});

/**
 * Everything the Pending page lists (open, and resolved in the last week).
 * It is read ahead when the person heads for the page, and held a while
 * after they leave it, so the page opens with its list.
 */
export const pendingInbox = defineLiveResource<PendingItemList>({
  name: "pendingInbox",
  scope: "account",
  read: (_, signal) => listPendingItems({ signal }),
  changedBy: { account_data_changed: pendingItemsChanged },
  fallback: { pollMs: pendingClockMs },
  releaseMs: 10 * 60_000,
});

/** The person's open items: all of them, or one chat's (`sessionId`). */
export const openPendingItems = defineLiveResource<
  PendingItemList,
  { sessionId?: string }
>({
  name: "openPendingItems",
  scope: "account",
  key: ({ sessionId }) => sessionId ?? "",
  read: ({ sessionId }, signal) =>
    listPendingItems({ signal, open: true, sessionId }),
  changedBy: { account_data_changed: pendingItemsChanged },
  fallback: {
    pollMs: pendingClockMs,
    while: (list) => Boolean(list?.items.length),
  },
});
