import {
  agentQuestionReplyText,
  nativeQuestionItemId,
} from "@bd777/foundry-protocol";
import { useCallback, useMemo, useRef } from "react";
import type {
  ChatAttachment,
  ItemWaitSelection,
} from "@bd777/foundry-protocol";
import {
  answerIssueQuestion,
  answerPendingItem,
  decidePendingItem,
  type PendingWriteOutcome,
  enqueueChatMessage,
  retryPendingItem,
  setPendingItemState,
  type PendingItem,
  type PendingItemList,
  type PendingSettableState,
} from "../../api";
import {
  openPendingItems,
  pendingInbox,
  prefetchLive,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { issuesEnabled } from "../../lib/feature-flags";
import {
  countPending,
  pendingCountsReads,
  useChangePendingCounts,
} from "./pending-counts";
import {
  pendingReplyRoute,
  pendingReplyText,
  pendingSetReplyText,
} from "./pending-model";

/**
 * Which part of the person's items a list holds: everything the Pending
 * page shows (open and resolved in the last week), only what is open, or
 * the open items of one chat.
 */
export type PendingItemsScope = "all" | "open" | { sessionId: string };

export interface PendingItems {
  list?: PendingItemList;
  /** The last read failed; the previous list, if any, is still shown. */
  failed: boolean;
  refresh: () => void;
  changeState: (
    item: PendingItem,
    state: PendingSettableState,
  ) => Promise<void>;
  /**
   * Sends the reply to the item's chat, with the files the person attached,
   * or answers its Issue, assistant question or waiting item (text only).
   */
  reply: (
    item: PendingItem,
    text: string,
    attachments?: ChatAttachment[],
    selection?: ItemWaitSelection,
    answers?: string[],
    questionSelections?: ItemWaitSelection[],
  ) => Promise<void>;
  replySet: (
    questions: readonly PendingItem[],
    answers: string[],
  ) => Promise<void>;
  /** Asks for one more attempt of an unprocessed assistant message. */
  retry: (item: PendingItem) => Promise<void>;
  /**
   * Allows or refuses the connector write an item stands for (DEV-265). The
   * answered item stays on its group's card with its outcome (the Server
   * lists it as held) and leaves the open counts at once.
   */
  decide: (item: PendingItem, allow: boolean) => Promise<PendingWriteOutcome>;
}

/**
 * A part of the person's pending items with the actions on them: the Pending
 * page reads all of it, the pages with request cards the open items, and a
 * chat's bar its own chat's. The sidebar and each chat's count are not read
 * from a list but from usePendingCounts. live/ keeps each list current
 * (pendingInbox, openPendingItems): read when shown and whenever the server
 * announces a change of the person's items.
 */
export function usePendingItems(
  scope: PendingItemsScope = "all",
  enabled = true,
): PendingItems {
  const sessionId = typeof scope === "object" ? scope.sessionId : undefined;
  const everything = scope === "all";
  const openScope = { sessionId };
  const inbox = useLive(pendingInbox, undefined, {
    enabled: enabled && everything,
  });
  const open = useLive(openPendingItems, openScope, {
    enabled: enabled && !everything,
  });
  const writeInbox = useLiveMutation(pendingInbox, undefined);
  const writeOpen = useLiveMutation(openPendingItems, openScope);
  const refreshInbox = useLiveRefresh(pendingInbox, undefined);
  const refreshOpen = useLiveRefresh(openPendingItems, openScope);
  const read = everything ? inbox : open;
  const list = useMemo(() => read.data && shownList(read.data), [read.data]);
  const held = useRef(read.data);
  held.current = read.data;
  const answerRequests = useRef(
    new Map<string, { payload: string; requestId: string }>(),
  );
  const changePendingCounts = useChangePendingCounts();
  const refresh = useCallback(() => {
    // A failure shows as `failed`.
    void (everything ? refreshInbox : refreshOpen)().catch(() => undefined);
  }, [everything, refreshInbox, refreshOpen]);

  // The person's answer shows at once; the announcement of it reads the
  // lists again.
  const settled = useCallback(
    (before: PendingItem, after: PendingItem, countsReads: number) => {
      if (held.current)
        (everything ? writeInbox : writeOpen)((current) =>
          withItem(current!, after),
        );
      changePendingCounts(before, after, countsReads);
    },
    [everything, writeInbox, writeOpen, changePendingCounts],
  );

  const changeState = useCallback<PendingItems["changeState"]>(
    async (item, state) => {
      const countsReads = pendingCountsReads();
      const changed = await setPendingItemState(item.id, state);
      settled(item, { ...item, ...changed }, countsReads);
    },
    [settled],
  );

  const reply = useCallback<PendingItems["reply"]>(
    async (
      item,
      text,
      attachments = [],
      selection,
      answers,
      questionSelections,
    ) => {
      const route = pendingReplyRoute(item);
      if (route === "issue" && item.issueId && item.eventId) {
        await answerIssueQuestion(item.issueId, item.eventId, text.trim());
      } else if (route === "answer") {
        const answer = text.trim();
        const payload = JSON.stringify({
          answer,
          selection,
          answers,
          questionSelections,
        });
        let submission = answerRequests.current.get(item.id);
        if (!submission || submission.payload !== payload) {
          submission = { payload, requestId: crypto.randomUUID() };
          answerRequests.current.set(item.id, submission);
        }
        const countsReads = pendingCountsReads();
        try {
          const changed = await answerPendingItem(
            item.id,
            answer,
            submission.requestId,
            selection,
            answers,
            questionSelections,
          );
          if (changed?.state)
            settled(item, { ...item, ...changed }, countsReads);
          answerRequests.current.delete(item.id);
        } catch (error) {
          refresh();
          throw error;
        }
        return;
      } else if (route === "chat" && item.sessionId) {
        // As the composer answers an Agent's question: into a running turn
        // at once, or the chat's next message when nothing runs.
        const result = await enqueueChatMessage(
          item.sessionId,
          {
            text:
              item.questions?.length && item.messageId && answers
                ? agentQuestionReplyText(
                    nativeQuestionItemId(item.messageId),
                    item.questions,
                    answers,
                  )
                : pendingReplyText(item, text),
            ...(attachments.length ? { attachments } : {}),
            runSettings: {},
            steer: true,
          },
          crypto.randomUUID(),
        );
        if (!result.ok) throw new Error(result.error);
      }
    },
    [settled, refresh],
  );

  const retry = useCallback<PendingItems["retry"]>(
    async (item) => {
      const countsReads = pendingCountsReads();
      const changed = await retryPendingItem(item.id, crypto.randomUUID());
      if (changed?.state) settled(item, { ...item, ...changed }, countsReads);
    },
    [settled],
  );

  const replySet = useCallback<PendingItems["replySet"]>(
    async (questions, answers) => {
      const result = await enqueueChatMessage(
        questions[0]!.sessionId!,
        {
          text: pendingSetReplyText(questions, answers),
          runSettings: {},
          steer: true,
        },
        crypto.randomUUID(),
      );
      if (!result.ok) throw new Error(result.error);
    },
    [],
  );

  const decide = useCallback<PendingItems["decide"]>(
    async (item, allow) => {
      const countsReads = pendingCountsReads();
      const outcome = await decidePendingItem(item.id, allow);
      settled(
        item,
        {
          ...item,
          state: "open",
          answer: outcome.status,
          answerReason: outcome.error,
          connectorWrite: item.connectorWrite && {
            ...item.connectorWrite,
            groupHeld: true,
          },
        },
        countsReads,
      );
      return outcome;
    },
    [settled],
  );

  return {
    list,
    failed: read.error !== undefined,
    refresh,
    changeState,
    reply,
    replySet,
    retry,
    decide,
  };
}

/**
 * Holds the person's open items (the list chat bars and the assistant's
 * pages show) while `enabled`, so a view that shows them has them at once.
 */
export function useHeldOpenPendingItems(enabled: boolean): void {
  useLive(openPendingItems, {}, { enabled });
}

/**
 * Reads the person's open items ahead: the person is heading for a page
 * that shows them (the assistant's).
 */
export function prefetchOpenPendingItems(): void {
  prefetchLive(openPendingItems, {});
}

/**
 * Reads the Pending page's list ahead: the person is heading for the page
 * (pointing at or focusing its entry).
 */
export function prefetchPendingInbox(): void {
  prefetchLive(pendingInbox, undefined);
}

/**
 * The list the app shows: without Issues' items while Issues are off, and
 * with the answered writes the Server holds on their group's card (they are
 * resolved there) shown as the card's rows, not counted as open.
 */
function shownList(list: PendingItemList): PendingItemList {
  const held = list.items.some((item) => item.connectorWrite?.groupHeld);
  const shown = held
    ? {
        ...list,
        items: list.items.map((item) =>
          item.connectorWrite?.groupHeld
            ? { ...item, state: "open" as const }
            : item,
        ),
      }
    : list;
  return issuesEnabled
    ? shown
    : recounted(
        shown.items.filter((item) => !item.issueId),
        shown.assistants,
      );
}

/** The list with one item replaced and its counts recounted. */
function withItem(list: PendingItemList, item: PendingItem): PendingItemList {
  return recounted(
    list.items.map((shown) => (shown.id === item.id ? item : shown)),
    list.assistants,
  );
}

/** `items` with their open counts; a notice counts only as a notice. */
function recounted(
  items: PendingItem[],
  assistants: PendingItemList["assistants"],
): PendingItemList {
  return { items, assistants, ...countPending(items) };
}
