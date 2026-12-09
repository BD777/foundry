import {
  agentQuestionReplyText,
  nativeQuestionItemId,
} from "@bd777/foundry-protocol";
import { useCallback, useEffect, useRef, useState } from "react";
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
  isAbortError,
  listPendingItems,
  retryPendingItem,
  setPendingItemState,
  type PendingItem,
  type PendingItemList,
  type PendingSettableState,
} from "../../api";
import { issuesEnabled } from "../../lib/feature-flags";
import {
  pendingReplyRoute,
  pendingReplyText,
  pendingRequest,
  pendingSetReplyText,
} from "./pending-model";

/** How often the list is read again while the page is visible. */
const pendingPollMs = 20_000;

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
   * answered item stays listed with its outcome (`decidedHere`), also across
   * reads, until `release`; it leaves the open counts at once.
   */
  decide: (item: PendingItem, allow: boolean) => Promise<PendingWriteOutcome>;
  /**
   * Lets the list forget the writes answered here (kept on their card with
   * `decidedHere` until then), and reads the list afresh, which drops them.
   */
  release: (ids: readonly string[]) => void;
}

/**
 * The person's pending items for the whole app: the sidebar count, the
 * Pending page and each chat's count read the same list. It is read when
 * the app opens, every 20 s while the tab is visible, when the tab comes
 * back, and whenever something asks (a chat's turn ended).
 */
export function usePendingItems(enabled = true): PendingItems {
  const [list, setList] = useState<PendingItemList>();
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  const request = useRef<{
    controller: AbortController;
    refreshQueued: boolean;
  } | null>(null);
  // Connector writes answered here, kept on their card with the outcome.
  const decided = useRef(new Map<string, PendingItem>());
  const answerRequests = useRef(
    new Map<string, { payload: string; requestId: string }>(),
  );

  const refresh = useCallback(function refreshPending(afterWrite = false) {
    if (!active.current) return;
    if (request.current) {
      // A slow response still has to reach the page. Coalesce updates
      // that arrive during this read into one subsequent request.
      if (afterWrite !== true) {
        request.current.refreshQueued = true;
        return;
      }
      // A read issued before a successful write may return the old item.
      request.current.controller.abort();
    }
    const current = {
      controller: new AbortController(),
      refreshQueued: false,
    };
    const { signal } = current.controller;
    request.current = current;
    listPendingItems({ signal })
      .then((value) => {
        if (signal.aborted) return;
        setList(withDecided(shownList(value), decided.current));
        setFailed(false);
      })
      .catch((reason: unknown) => {
        if (!signal.aborted && !isAbortError(reason)) setFailed(true);
      })
      .finally(() => {
        if (request.current !== current) return;
        request.current = null;
        if (current.refreshQueued) refreshPending();
      });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    active.current = true;
    refresh();
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, pendingPollMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active.current = false;
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
      request.current?.controller.abort();
      request.current = null;
    };
  }, [enabled, refresh]);

  const changeState = useCallback<PendingItems["changeState"]>(
    async (item, state) => {
      const changed = await setPendingItemState(item.id, state);
      setList((shown) => shown && withItem(shown, { ...item, ...changed }));
      refresh(true);
    },
    [refresh],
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
            setList(
              (shown) => shown && withItem(shown, { ...item, ...changed }),
            );
          answerRequests.current.delete(item.id);
        } catch (error) {
          refresh();
          throw error;
        }
        refresh(true);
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
      refresh(true);
    },
    [refresh],
  );

  const retry = useCallback<PendingItems["retry"]>(
    async (item) => {
      const changed = await retryPendingItem(item.id, crypto.randomUUID());
      if (changed?.state)
        setList((shown) => shown && withItem(shown, { ...item, ...changed }));
      refresh(true);
    },
    [refresh],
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
      refresh(true);
    },
    [refresh],
  );

  const decide = useCallback<PendingItems["decide"]>(async (item, allow) => {
    const outcome = await decidePendingItem(item.id, allow);
    decided.current.set(item.id, { ...item, decidedHere: outcome });
    setList((current) => current && withDecided(current, decided.current));
    return outcome;
  }, []);

  const release = useCallback(
    (ids: readonly string[]) => {
      for (const id of ids) decided.current.delete(id);
      // A read that began before the answers must not bring the writes back
      // as open: the read that follows is a fresh one.
      refresh(true);
    },
    [refresh],
  );

  return {
    list,
    failed,
    refresh,
    changeState,
    reply,
    replySet,
    retry,
    decide,
    release,
  };
}

/** The list the app shows: without Issues' items while Issues are off. */
function shownList(list: PendingItemList): PendingItemList {
  return issuesEnabled
    ? list
    : recounted(
        list.items.filter((item) => !item.issueId),
        list.assistants,
      );
}

/** The list with one item replaced and its counts recounted. */
function withItem(list: PendingItemList, item: PendingItem): PendingItemList {
  return recounted(
    list.items.map((shown) => (shown.id === item.id ? item : shown)),
    list.assistants,
  );
}

/**
 * The list with the writes answered here shown as answered: still on their
 * card with the outcome (as open, so a group's card keeps all its rows), and
 * not counted.
 */
function withDecided(
  list: PendingItemList,
  decided: ReadonlyMap<string, PendingItem>,
): PendingItemList {
  if (!decided.size) return list;
  const known = new Set(list.items.map((item) => item.id));
  const items = [
    ...list.items.map((item) => {
      const kept = decided.get(item.id);
      return kept
        ? {
            ...kept,
            ...item,
            state: "open" as const,
            decidedHere: kept.decidedHere,
          }
        : item;
    }),
    ...[...decided.values()].filter((item) => !known.has(item.id)),
  ];
  return recounted(items, list.assistants);
}

/** `items` with their open counts; a notice counts only as a notice. */
function recounted(
  items: PendingItem[],
  assistants: PendingItemList["assistants"],
): PendingItemList {
  const bySession: Record<string, number> = {};
  let open = 0;
  let assistantOpen = 0;
  let noticeOpen = 0;
  for (const shown of items) {
    if (shown.state !== "open" || shown.decidedHere) continue;
    if (shown.handler === "assistant") {
      assistantOpen += 1;
      continue;
    }
    if (!pendingRequest(shown)) {
      noticeOpen += 1;
      continue;
    }
    open += 1;
    if (shown.sessionId && !shown.issueId)
      bySession[shown.sessionId] = (bySession[shown.sessionId] ?? 0) + 1;
  }
  return { items, assistants, open, assistantOpen, bySession, noticeOpen };
}
