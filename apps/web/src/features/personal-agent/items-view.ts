import { useEffect, useState } from "react";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import type { ItemsGroupBy } from "./items-model";

/** The person's view of the open items: how the rest is grouped, and only starred ones. */
export interface ItemsView {
  groupBy: ItemsGroupBy;
  onlyStarred: boolean;
}

export const itemsViewStorageKey = "foundry.items.view";
export const itemsGroupParam = "group";
export const itemsStarredParam = "starred";

const defaultView: ItemsView = { groupBy: "date", onlyStarred: false };

function storedView(): ItemsView {
  try {
    const saved: unknown = JSON.parse(
      window.localStorage.getItem(itemsViewStorageKey) ?? "null",
    );
    if (!saved || typeof saved !== "object") return defaultView;
    const { groupBy, onlyStarred } = saved as Partial<ItemsView>;
    return {
      groupBy: groupBy === "workspace" ? "workspace" : "date",
      onlyStarred: onlyStarred === true,
    };
  } catch {
    return defaultView;
  }
}

/**
 * This device's view of the items: a link's parameters when the page opens
 * with them, else the view last chosen here. A choice is remembered; the
 * view is written to the URL, which never drives it back.
 */
export function useItemsView(): [ItemsView, (next: ItemsView) => void] {
  const [view, setView] = useState<ItemsView>(() => {
    const stored = storedView();
    const group = readPageQuery(itemsGroupParam);
    const starred = readPageQuery(itemsStarredParam);
    return {
      groupBy:
        group === "workspace" || group === "date" ? group : stored.groupBy,
      onlyStarred: starred ? starred === "1" : stored.onlyStarred,
    };
  });
  const choose = (next: ItemsView) => {
    setView(next);
    try {
      window.localStorage.setItem(itemsViewStorageKey, JSON.stringify(next));
    } catch {
      // The choice still holds on this page.
    }
  };
  const { groupBy, onlyStarred } = view;
  useEffect(() => {
    replacePageQuery({
      [itemsGroupParam]: groupBy === "workspace" ? "workspace" : "",
      [itemsStarredParam]: onlyStarred ? "1" : "",
    });
  }, [groupBy, onlyStarred]);
  return [view, choose];
}
