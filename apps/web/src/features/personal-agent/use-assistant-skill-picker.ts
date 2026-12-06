import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AssistantComposerSkills,
  PersonalAgent,
} from "@bd777/foundry-protocol";
import {
  ApiError,
  getAssistantComposerSkills,
  onAuthRequired,
} from "../../api";
import type {
  ComposerSlashPicker,
  SlashSuggestion,
} from "../../components/ui/slash-menu";
import { onStreamEvent } from "../../stream";
import {
  assistantSkillRows,
  assistantWorkspaceRows,
  findAssistantSkills,
} from "./assistant-skill-picker";

const cacheMs = 60_000;
type Snapshot = { catalog: AssistantComposerSkills; checkedAt: number };
type Entry = { snapshot?: Snapshot; request?: Promise<Snapshot> };
const cache = new Map<string, Entry>();

function entryFor(key: string): Entry {
  const existing = cache.get(key);
  if (existing) return existing;
  if (cache.size >= 24) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  const entry: Entry = {};
  cache.set(key, entry);
  return entry;
}

function recentSkills(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(stored)
      ? stored.filter((id): id is string => typeof id === "string").slice(0, 24)
      : [];
  } catch {
    return [];
  }
}

export function useAssistantSkillPicker(
  agent: PersonalAgent,
  itemId: string | undefined,
  itemHome: string | undefined,
  enabled: boolean,
  onWorkspacePick?: (item: SlashSuggestion) => void,
): ComposerSlashPicker | undefined {
  const { t } = useTranslation("ui");
  const key = JSON.stringify([
    agent.userId,
    agent.id,
    agent.workspaceId,
    agent.permissionPackageId,
    agent.settings?.revision,
    itemId,
    itemHome,
  ]);
  const recentKey = JSON.stringify([
    "assistant-skill-recents",
    agent.userId,
    agent.id,
  ]);
  const { id: assistantId } = agent;
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<{
    key: string;
    snapshot?: Snapshot;
    failed?: boolean;
  }>();
  const [recentVersion, setRecentVersion] = useState(0);
  const [online, setOnline] = useState(() => navigator.onLine);

  const onOpen = useCallback(() => {
    const entry = cache.get(key);
    if (!entry?.snapshot || Date.now() - entry.snapshot.checkedAt >= cacheMs) {
      setRefresh((count) => count + 1);
    }
  }, [key]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const entry = entryFor(key);
    const cached = entry.snapshot;
    if (cached && Date.now() - cached.checkedAt < cacheMs) {
      setState({ key, snapshot: cached });
    } else {
      setState({ key });
      const request =
        entry.request ??
        getAssistantComposerSkills(assistantId, itemId)
          .then((catalog) => {
            const snapshot = { catalog, checkedAt: Date.now() };
            entry.snapshot = snapshot;
            return snapshot;
          })
          .finally(() => {
            entry.request = undefined;
          });
      entry.request = request;
      void request.then(
        (snapshot) => {
          if (active && cache.get(key) === entry) setState({ key, snapshot });
        },
        (error: unknown) => {
          if (
            error instanceof ApiError &&
            [401, 403, 404].includes(error.status)
          )
            entry.snapshot = undefined;
          if (active && cache.get(key) === entry)
            setState({ key, failed: true });
        },
      );
    }
    return () => {
      active = false;
    };
  }, [assistantId, enabled, itemId, key, refresh]);

  useEffect(() => {
    if (!enabled) return;
    let refreshTimer: number | undefined;
    const invalidate = () => {
      cache.delete(key);
      if (refreshTimer === undefined) setState({ key });
      window.clearTimeout(refreshTimer);
      // A restart or a bulk edit can publish several overlapping changes.
      // Discard the old scope immediately and read the settled catalog once.
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        setRefresh((count) => count + 1);
      }, 1_000);
    };
    const stop = [
      onAuthRequired(() => {
        cache.clear();
        setState(undefined);
      }),
      onStreamEvent("workspace_members_updated", invalidate),
      // Device availability is advisory and refreshes on the next cold open.
      // Connection heartbeats can arrive in bursts after a Server handoff.
      onStreamEvent("device_status_changed", onOpen),
      onStreamEvent(
        "foundry_data_changed",
        ({ resources }) => {
          if (
            !resources ||
            resources.some((field) =>
              [
                "workspace",
                "workspaces",
                "workspaceSkills",
                "providerHealth",
                "promotedSkills",
                "permissionPackages",
                "connectorSkills",
              ].includes(field),
            )
          )
            invalidate();
        },
        { onResync: onOpen },
      ),
    ];
    const reconnect = () => {
      setOnline(true);
      onOpen();
    };
    const disconnect = () => setOnline(false);
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", disconnect);
    return () => {
      window.clearTimeout(refreshTimer);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", disconnect);
      stop.forEach((unsubscribe) => unsubscribe());
    };
  }, [enabled, key, onOpen]);

  const snapshot = state?.key === key ? state.snapshot : undefined;
  useEffect(() => {
    if (online || !snapshot) return;
    const timer = window.setTimeout(
      () => {
        cache.delete(key);
        setState({ key, failed: true });
      },
      Math.max(0, snapshot.checkedAt + cacheMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [key, online, snapshot]);

  const rows = useMemo(
    () =>
      snapshot
        ? assistantSkillRows(
            snapshot.catalog,
            t("slashMenu.assistant"),
            t("slashMenu.offline"),
          )
        : [],
    [snapshot, t],
  );
  return useMemo(() => {
    if (!enabled) return undefined;
    void recentVersion;
    const recent = recentSkills(recentKey);
    return {
      status: snapshot
        ? !online
          ? t("slashMenu.cached", {
              time: new Date(snapshot.checkedAt).toLocaleTimeString(),
            })
          : !snapshot.catalog.runtime
            ? t("slashMenu.runtimeUnavailable")
            : undefined
        : t(
            state?.key === key && state.failed
              ? "slashMenu.failed"
              : "slashMenu.loading",
          ),
      onOpen,
      onPick: (item: SlashSuggestion) => {
        if (item.workspace) {
          onWorkspacePick?.(item);
          return;
        }
        if (!item.id) return;
        try {
          localStorage.setItem(
            recentKey,
            JSON.stringify(
              [item.id, ...recent.filter((id) => id !== item.id)].slice(0, 24),
            ),
          );
          setRecentVersion((count) => count + 1);
        } catch {
          // The draft still works without browser storage.
        }
      },
      search: (query, browseLimit) =>
        findAssistantSkills(rows, query, recent, browseLimit),
      searchWorkspaces: onWorkspacePick
        ? (query) =>
            findAssistantSkills(
              snapshot
                ? assistantWorkspaceRows(
                    snapshot.catalog,
                    t("slashMenu.offline"),
                  )
                : [],
              query,
              [],
              12,
            )
        : undefined,
    };
  }, [
    enabled,
    key,
    onOpen,
    onWorkspacePick,
    online,
    recentKey,
    recentVersion,
    rows,
    snapshot,
    state,
    t,
  ]);
}
