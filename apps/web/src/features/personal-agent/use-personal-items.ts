import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PersonalAgentItem,
  PersonalAgentItemDetail,
  PersonalAgentItemList,
  PersonalAgentItemOwner,
  PersonalAgentItemPlanChoice,
  PersonalAgentItemReport,
  PersonalAgentItemStatus,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";
import {
  deletePersonalAgentItem,
  getPersonalAgentItemReport,
  updatePersonalAgentItem,
  type PersonalAgentItemsQuery,
} from "../../api";
import { serverErrorText } from "../../lib/errors";
import {
  assistantItemDetail,
  assistantItemsPageSize,
  assistantItemPages,
  assistantItemOperations,
  assistantItems,
  itemSeen,
  readAssistantItemsPage,
  withListItems,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { onStreamEvent } from "../../stream";
import { assistantSessionEventTypes } from "./assistant-session-events";

const refreshDelayMs = 400;

/** How many items one page of the list asks for; 「加载更多」 asks for the next. */
export const itemsPageSize = assistantItemsPageSize;

interface LiveRead<T> {
  value?: T;
  error: string;
  reload: () => Promise<void>;
}

/**
 * A read that follows its key: the value shown belongs to the current key
 * only, a late answer for an older key is dropped, and the read repeats when
 * one of the assistant's sessions starts or ends. `load` undefined reads nothing.
 */
function useLiveRead<T>(
  load: (() => Promise<T>) | undefined,
  loadKey: string,
  keepValueOnError = false,
): LiveRead<T> {
  const [state, setState] = useState<{
    key: string;
    value?: T;
    error: string;
  }>({ key: "", error: "" });
  const loadRef = useRef(load);
  const sequence = useRef(0);
  useEffect(() => {
    loadRef.current = load;
  });

  const reload = useCallback(async () => {
    const current = loadRef.current;
    const mine = ++sequence.current;
    if (!current) return;
    try {
      const value = await current();
      if (mine === sequence.current)
        setState({ key: loadKey, value, error: "" });
    } catch (reason) {
      if (mine === sequence.current)
        setState((previous) => ({
          key: loadKey,
          value:
            keepValueOnError && previous.key === loadKey
              ? previous.value
              : undefined,
          error: serverErrorText(reason),
        }));
    }
  }, [loadKey, keepValueOnError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reload(), refreshDelayMs);
    };
    const stops = assistantSessionEventTypes.map((type) =>
      onStreamEvent(type, () => schedule(), { onResync: schedule }),
    );
    return () => {
      window.clearTimeout(timer);
      stops.forEach((stop) => stop());
    };
  }, [reload]);

  const current = state.key === loadKey;
  return {
    value: current ? state.value : undefined,
    error: current ? state.error : "",
    reload,
  };
}

/**
 * A reload that never fails: the failure of a read shows as the live
 * resource's error. Stable while `refresh` is, as effects depend on it.
 */
function useReload(refresh: () => Promise<void>): () => Promise<void> {
  return useCallback(() => refresh().catch(() => undefined), [refresh]);
}

/** What the views of a live resource read: its value, failure and a reload. */
function liveRead<T>(
  data: T | undefined,
  error: unknown,
  reload: () => Promise<void>,
): LiveRead<T> {
  return {
    value: data,
    error: error ? serverErrorText(error) : "",
    reload,
  };
}

/** One page of the person's items; `query` undefined reads nothing. */
export function usePersonalItems(
  assistantId: string | undefined,
  query: PersonalAgentItemsQuery | undefined,
): LiveRead<PersonalAgentItemList> {
  const params = { assistantId, query: query ?? {} };
  const { data, error } = useLive(assistantItems, params, {
    enabled: query !== undefined,
  });
  const reload = useReload(useLiveRefresh(assistantItems, params));
  return liveRead(data, error, reload);
}

export interface PagedPersonalItems {
  items: PersonalAgentItem[];
  total: number;
  hasMore: boolean;
  /** Set while the first page of a new query is on its way. */
  loading: boolean;
  error: string;
  /** Asks for the next page, after the last one shown. */
  loadMore: () => Promise<void>;
  /** Reads again from the top, keeping as many pages as were shown. */
  reload: () => Promise<void>;
  /** Shows the item's answers as seen at once (the person is looking). */
  markSeen: (itemId: string) => void;
}

/**
 * The person's items as pages: each page ends where `nextOffset` says the
 * next one starts, so the list has no fixed cap. A reload reads the pages
 * shown again; a stale answer never replaces a newer one.
 */
export function usePagedPersonalItems(
  assistantId: string | undefined,
  query: PersonalAgentItemsQuery | undefined,
): PagedPersonalItems {
  const params = { assistantId, query: query ?? {} };
  const { data: pages, error } = useLive(assistantItemPages, params, {
    enabled: query !== undefined,
  });
  const reload = useReload(useLiveRefresh(assistantItemPages, params));
  const addPage = useLiveMutation(assistantItemPages, params);
  const key = assistantItemPages.key(params);
  const shown = useRef({ key, params });
  shown.current = { key, params };
  const [more, setMore] = useState<{ key: string; error: string }>();

  const lastPage = pages?.[pages.length - 1];
  const nextOffset = lastPage?.nextOffset;
  // An error of the page asked for ends with the next answer of the list.
  useEffect(() => setMore(undefined), [pages]);
  const loadMore = useCallback(async () => {
    if (nextOffset === undefined) return;
    const asked = shown.current;
    try {
      const page = await readAssistantItemsPage(asked.params, nextOffset);
      // The list may have changed its query meanwhile.
      if (shown.current.key !== asked.key) return;
      addPage((held) =>
        held && held[held.length - 1]?.nextOffset === nextOffset
          ? [...held, page]
          : (held ?? []),
      );
    } catch (reason) {
      if (shown.current.key === asked.key)
        setMore({ key: asked.key, error: serverErrorText(reason) });
    }
  }, [nextOffset, addPage]);
  const markSeen = useCallback(
    (itemId: string) =>
      addPage((held) =>
        held?.map((page) =>
          withListItems(page, (item) =>
            item.id === itemId ? itemSeen(item) : item,
          ),
        ),
      ),
    [addPage],
  );

  return {
    items: pages ? pages.flatMap((page) => page.items) : [],
    total: pages?.[0]?.total ?? 0,
    hasMore: nextOffset !== undefined,
    loading: !pages,
    error: error ? serverErrorText(error) : more?.key === key ? more.error : "",
    loadMore,
    reload,
    markSeen,
  };
}

/** One item with its timeline; `itemId` undefined reads nothing. */
export function usePersonalItemDetail(
  assistantId: string | undefined,
  itemId: string | undefined,
): LiveRead<PersonalAgentItemDetail> & { markSeen: () => void } {
  const params = { assistantId, itemId: itemId ?? "" };
  const { data, error } = useLive(assistantItemDetail, params, {
    enabled: itemId !== undefined,
  });
  const reload = useReload(useLiveRefresh(assistantItemDetail, params));
  const write = useLiveMutation(assistantItemDetail, params);
  const markSeen = useCallback(
    () => write((held) => held && { ...held, item: itemSeen(held.item) }),
    [write],
  );
  return { ...liveRead(data, error, reload), markSeen };
}

/** The deterministic review of a range; `range` undefined reads nothing. */
export function usePersonalItemReport(
  assistantId: string | undefined,
  range: { from: string; to: string } | undefined,
): LiveRead<PersonalAgentItemReport> {
  return useLiveRead(
    range
      ? () => getPersonalAgentItemReport(assistantId, range.from, range.to)
      : undefined,
    JSON.stringify([assistantId ?? "", range ?? null]),
  );
}

/**
 * One item's runs (live/ assistantItemOperations): its plan shows the latest
 * one. `itemId` undefined reads nothing.
 */
export function usePersonalItemOperations(
  assistantId: string | undefined,
  itemId: string | undefined,
): LiveRead<PersonalAgentOperationSummary[]> {
  const params = { assistantId, itemId: itemId ?? "" };
  const read = useLive(assistantItemOperations, params, {
    enabled: itemId !== undefined,
  });
  const reload = useReload(useLiveRefresh(assistantItemOperations, params));
  return liveRead(read.data, read.error, reload);
}

/**
 * The person's edits, the archive switch and the delete. Each call changes
 * one fact and the caller reloads what it shows; failures reach the caller.
 */
export const personalItemActions = {
  setStatus(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    status: PersonalAgentItemStatus,
    reason?: string,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      status,
      reason,
    });
  },
  setOwner(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    owner: PersonalAgentItemOwner,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      owner,
    });
  },
  setText(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    text: string,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      text,
    });
  },
  /** The person's choice of route and dependencies; the server merges it. */
  setPlan(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    plan: PersonalAgentItemPlanChoice,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      plan,
    });
  },
  /** Moves an open item to another workspace; "" moves it to the assistant's inbox. */
  setHome(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    workspaceId: string,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      plan: { workspaceId },
    });
  },
  /** Stars the item, the person's own mark, or unstars it; it needs no revision. */
  setStarred(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    starred: boolean,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, { starred });
  },
  /** Archives a closed item, or brings it back; the server refuses an open one. */
  setArchived(
    assistantId: string | undefined,
    item: PersonalAgentItem,
    archived: boolean,
  ): Promise<PersonalAgentItem> {
    return updatePersonalAgentItem(assistantId, item.id, {
      revision: item.revision,
      archived,
    });
  },
  remove(assistantId: string | undefined, item: PersonalAgentItem) {
    return deletePersonalAgentItem(assistantId, item.id);
  },
};
