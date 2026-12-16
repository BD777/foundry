import type { AssistantComposerSkills } from "@bd777/foundry-protocol";
import { ApiError, getAssistantComposerSkills, onAuthRequired } from "../api";
import { onStreamEvent, onStreamLifecycle } from "../stream";

const freshMs = 60_000;
const maxEntries = 24;
const storageKey = "foundry:assistant-skill-catalog:v1";
const empty = {};

type SavedCatalog = { catalog: AssistantComposerSkills; etag: string };
/** What the composer knows of one catalog: held, being read, failed. */
export type AssistantSkillCatalogState = State;

type State = {
  catalog?: AssistantComposerSkills;
  checkedAt?: number;
  loading?: boolean;
  failed?: boolean;
};

type Entry = {
  state: State;
  listeners: Set<() => void>;
  controller?: AbortController;
  get: () => State;
  subscribe: (listener: () => void) => () => void;
  refresh: (itemId?: string) => void;
};

const entries = new Map<string, Entry>();
let account: string | undefined;
let stop: (() => void) | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

function loadSaved(userId: string): Record<string, SavedCatalog> {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (saved?.userId === userId && saved.entries) return saved.entries;
  } catch {
    // Private browsing and storage limits must not disable the picker.
  }
  return {};
}

function clearSaved() {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Storage may be blocked by the browser.
  }
}

function storeSaved(userId: string, key: string, value: SavedCatalog) {
  try {
    const saved = loadSaved(userId);
    delete saved[key];
    const recent = Object.entries({ ...saved, [key]: value }).slice(
      -maxEntries,
    );
    localStorage.setItem(
      storageKey,
      JSON.stringify({ userId, entries: Object.fromEntries(recent) }),
    );
  } catch {
    // Quota is shared with other browser state.
  }
}

function publish(entry: Entry, state: State) {
  entry.state = state;
  for (const listener of entry.listeners) listener();
}

function discard() {
  for (const [key, entry] of entries) {
    entry.controller?.abort();
    entry.controller = undefined;
    if (entry.listeners.size) publish(entry, empty);
    else entries.delete(key);
  }
}

function invalidate() {
  discard();
  clearSaved();
  if (refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    for (const entry of entries.values()) {
      if (entry.listeners.size) entry.refresh();
    }
  }, 1000);
}

export function setAssistantSkillCatalogAccount(userId: string | undefined) {
  if (account === userId) return;
  stop?.();
  stop = undefined;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  discard();
  if (account || !userId || !Object.keys(loadSaved(userId)).length)
    clearSaved();
  account = userId;
}

function subscribeToCatalogChanges() {
  if (stop) return;

  const subscriptions = [
    onAuthRequired(() => setAssistantSkillCatalogAccount(undefined)),
    onStreamEvent("workspace_members_updated", invalidate),
    onStreamEvent("foundry_data_changed", ({ resources }) => {
      if (
        !resources ||
        resources.some((field) =>
          [
            "workspaceSkills",
            "workspaceSkillBindings",
            "connectorSkills",
            "connectorPackages",
            "skillBundles",
            "deviceTools",
          ].includes(field),
        ) ||
        (resources.includes("workspaces") && !resources.includes("devices"))
      )
        invalidate();
    }),
    onStreamLifecycle({
      // A played-back stream is current. During a gap, cached grants
      // cannot be trusted until the server has checked them again.
      onError: discard,
      onResync: ({ initial }) => {
        if (!initial) invalidate();
      },
      onOpen: () => {
        for (const entry of entries.values()) {
          if (entry.listeners.size) entry.refresh();
        }
      },
    }),
  ];
  const online = () => {
    for (const entry of entries.values()) {
      if (entry.listeners.size) entry.refresh();
    }
  };
  window.addEventListener("offline", discard);
  window.addEventListener("online", online);
  stop = () => {
    window.removeEventListener("offline", discard);
    window.removeEventListener("online", online);
    subscriptions.forEach((unsubscribe) => unsubscribe());
  };
}

export function assistantSkillCatalog(
  userId: string,
  key: string,
  assistantId: string,
  itemId?: string,
): Entry {
  const existing = entries.get(key);
  if (existing) return existing;
  if (entries.size >= maxEntries) {
    const inactive = [...entries].find(
      ([, entry]) => !entry.listeners.size && !entry.controller,
    );
    if (inactive) entries.delete(inactive[0]);
  }
  let latestItem = itemId;
  const entry: Entry = {
    state: empty,
    listeners: new Set(),
    get: () => entry.state,
    subscribe: (listener) => {
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    refresh: (itemId) => {
      latestItem = itemId ?? latestItem;
      if (
        account !== userId ||
        entry.controller ||
        refreshTimer !== undefined ||
        (entry.state.checkedAt !== undefined &&
          Date.now() - entry.state.checkedAt < freshMs)
      )
        return;

      // Keep the shared stream subscription after the first catalog read so
      // cached grants are invalidated even when the picker is unmounted.
      subscribeToCatalogChanges();
      const controller = new AbortController();
      entry.controller = controller;
      publish(entry, { ...entry.state, loading: true, failed: false });
      const saved = loadSaved(userId)[key];
      // A persisted snapshot may predate a revocation. Only reuse it after
      // an authorized conditional read confirms the exact response.
      void getAssistantComposerSkills(
        assistantId,
        latestItem,
        saved,
        controller.signal,
      ).then(
        ({ catalog, etag }) => {
          if (entry.controller !== controller) return;
          entry.controller = undefined;
          if (etag) storeSaved(userId, key, { catalog, etag });
          publish(entry, { catalog, checkedAt: Date.now() });
        },
        (error: unknown) => {
          if (entry.controller !== controller) return;
          entry.controller = undefined;
          if (
            error instanceof ApiError &&
            [401, 403, 404].includes(error.status)
          ) {
            discard();
            clearSaved();
          }
          publish(entry, {
            ...entry.state,
            checkedAt: Date.now(),
            loading: false,
            failed: true,
          });
        },
      );
    },
  };
  entries.set(key, entry);
  return entry;
}
