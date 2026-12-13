import type {
  AccountDataChangedPayload,
  ChatsChangedPayload,
  FoundryDataChangedPayload,
} from "@bd777/foundry-protocol";
import {
  getPendingCounts,
  listPendingItems,
  type PendingCountsBody,
  type PendingItemList,
} from "../../api";
import { defineLiveResource } from "../define";

/**
 * How often pending items are read while shown even without an announcement,
 * as before CHAT-31: some requests are written only when the list is read
 * (inbox failures, re-authorization, connector-write proposals), an open
 * item can expire and the recently resolved window moves with the clock.
 * Reads are conditional: an unchanged answer is a 304 without a body.
 */
const pendingClockMs = 20_000;

/**
 * What changes pending items without a `pendingItems` announcement: the
 * assistant's inbox (its failures become requests), and chats archived,
 * restored or removed (the counts leave out items of archived chats): in
 * Foundry (chat_layout_changed), or in a native app, which a device's chat
 * sync reports as chats leaving the chat list or as a changed archive. The
 * chats a sync sends while a native chat grows change nothing here.
 */
const pendingItemsChanged = {
  account_data_changed: (
    payload: AccountDataChangedPayload,
  ): "read" | undefined =>
    payload.resources.some(
      (resource) =>
        resource === "pendingItems" || resource === "assistantInbox",
    )
      ? "read"
      : undefined,
  chat_layout_changed: (): "read" => "read",
  chats_changed: (payload: ChatsChangedPayload): "read" | undefined =>
    payload.removed.length ? "read" : undefined,
  foundry_data_changed: (
    payload: FoundryDataChangedPayload,
  ): "read" | undefined =>
    payload.resources?.includes("chats") &&
    payload.resources.includes("agentSessions")
      ? "read"
      : undefined,
};

/** The person's open items in numbers: the sidebar, the title, each chat. */
export const pendingCounts = defineLiveResource<PendingCountsBody>({
  name: "pendingCounts",
  scope: "account",
  read: (_, signal) => getPendingCounts({ signal }),
  changedBy: pendingItemsChanged,
  fallback: { pollMs: pendingClockMs },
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
  changedBy: pendingItemsChanged,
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
  changedBy: pendingItemsChanged,
  fallback: { pollMs: pendingClockMs },
});
