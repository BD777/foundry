import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgent } from "@bd777/foundry-protocol";
import type {
  ComposerSlashPicker,
  SlashSuggestion,
} from "../../components/ui/slash-menu";
import {
  assistantSkillCatalog,
  setAssistantSkillCatalogAccount,
} from "../../lib/assistant-skill-catalog";
import {
  assistantSkillRows,
  assistantWorkspaceRows,
  findAssistantSkills,
} from "./assistant-skill-picker";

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
    itemId ? ["item", itemHome || itemId] : ["assistant"],
  ]);
  const recentKey = JSON.stringify([
    "assistant-skill-recents",
    agent.userId,
    agent.id,
  ]);
  const { id: assistantId, userId } = agent;
  const [recentVersion, setRecentVersion] = useState(0);
  const entry = useMemo(
    () => assistantSkillCatalog(userId, key, assistantId, itemId),
    [userId, key, assistantId, itemId],
  );
  const state = useSyncExternalStore(entry.subscribe, entry.get);
  useEffect(() => {
    if (!enabled) return;
    setAssistantSkillCatalogAccount(userId);
    entry.refresh(itemId);
  }, [enabled, entry, itemId, userId]);

  const onOpen = useCallback(() => entry.refresh(itemId), [entry, itemId]);
  const rows = useMemo(
    () =>
      state.catalog
        ? assistantSkillRows(
            state.catalog,
            t("slashMenu.assistant"),
            t("slashMenu.offline"),
          )
        : [],
    [state.catalog, t],
  );
  return useMemo(() => {
    if (!enabled) return undefined;
    void recentVersion;
    const recent = recentSkills(recentKey);
    return {
      pending: !state.catalog || state.loading,
      status:
        state.loading || (!state.catalog && !state.failed)
          ? t("slashMenu.loading")
          : state.failed
            ? t("slashMenu.failed")
            : !state.catalog?.runtime
              ? t("slashMenu.runtimeUnavailable")
              : undefined,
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
              state.catalog
                ? assistantWorkspaceRows(state.catalog, t("slashMenu.offline"))
                : [],
              query,
              [],
              12,
            )
        : undefined,
    };
  }, [
    enabled,
    onOpen,
    onWorkspacePick,
    recentKey,
    recentVersion,
    rows,
    state,
    t,
  ]);
}
