import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentSession } from "@bd777/foundry-protocol";
import {
  getAgentSessionSummary,
  loadFoundryData,
  type PendingItem,
} from "../api";
import type { FoundryData } from "../api-types";
import { workspaceComposerSkills } from "../components/conversation/composer-slash";
import { Alert } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/loading";
import { Dialog } from "../components/ui/dialog";
import type { ToastTone } from "../components/ui/toast";
import { useChatFeature } from "../features/chat";
import type { PendingItems } from "../features/pending";
import { mergeLoadedAgentSession } from "../lib/agent-session-events";
import { serverErrorText } from "../lib/errors";
import { deviceConnection } from "../lib/device-connection";
import { currentWorkspaceAgents } from "./workspace-selectors";

export interface ItemSource {
  itemId: string;
  entry?: PendingItem;
  sessionId: string;
  trigger: HTMLElement | null;
}

export function ItemSourceDialog({
  data,
  notify,
  onClose,
  pending,
  source,
  viewerId,
}: {
  data: FoundryData;
  notify: (message: string, tone?: ToastTone) => void;
  onClose: () => void;
  pending: PendingItems;
  source: ItemSource;
  viewerId?: string;
}) {
  const { t } = useTranslation("personalAgent");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    session: AgentSession;
    workspaceData?: FoundryData;
  }>();
  const [error, setError] = useState("");
  const activeWorkspaceId = data.workspace.id;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    async function load() {
      const session = await getAgentSessionSummary(source.sessionId, {
        signal,
      });
      if (session.workspaceId === activeWorkspaceId) return { session };
      // Agents and workspace skills in the shell only cover its active workspace.
      const { data: workspaceData } = await loadFoundryData(
        session.workspaceId,
        {
          fields: [
            "agents",
            "agentProfiles",
            "builtinSkills",
            "providerHealth",
            "workspaceSkills",
          ],
          signal,
        },
      );
      return { session, workspaceData };
    }
    void load().then(
      (result) => {
        if (!signal.aborted) setLoaded(result);
      },
      (reason: unknown) => {
        if (!signal.aborted) setError(serverErrorText(reason));
      },
    );
    return () => controller.abort();
  }, [activeWorkspaceId, source.sessionId, attempt]);

  return (
    <Dialog
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0 max-[700px]:p-0"
      description={
        source.entry ? t("items.needsYou.sourceDescription") : undefined
      }
      onClose={onClose}
      returnFocusTo={source.trigger}
      size="preview"
      title={t("items.needsYou.sourceTitle")}
    >
      {loaded ? (
        <ItemSourceConversation
          data={
            loaded.workspaceData ? { ...data, ...loaded.workspaceData } : data
          }
          messageId={source.entry?.messageId}
          notify={notify}
          pending={pending}
          session={loaded.session}
          viewerId={viewerId}
        />
      ) : (
        <div className="p-4">
          {error ? (
            <Alert
              actions={
                <Button
                  size="sm"
                  onClick={() => {
                    setError("");
                    setAttempt((value) => value + 1);
                  }}
                >
                  {t("retry")}
                </Button>
              }
              title={t("conversation.loadFailed")}
              tone="error"
            >
              {error}
            </Alert>
          ) : (
            <Skeleton label={t("loading")} rows={3} variant="rows" />
          )}
        </div>
      )}
    </Dialog>
  );
}

/** Uses the regular chat controller with an explicit source session and no route selection. */
function ItemSourceConversation({
  data,
  messageId,
  notify,
  pending,
  session,
  viewerId,
}: {
  data: FoundryData;
  messageId?: string;
  notify: (message: string, tone?: ToastTone) => void;
  pending: PendingItems;
  session: AgentSession;
  viewerId?: string;
}) {
  const { id, workspaceId } = session;
  const workspace =
    data.workspace.id === workspaceId
      ? data.workspace
      : data.workspaces.find((row) => row.id === workspaceId);
  const device = data.devices.find((row) => row.id === workspace?.deviceId);
  const agents = useMemo(
    () => (workspace ? currentWorkspaceAgents(data.agents, workspace) : []),
    [data.agents, workspace],
  );
  const [loadedSessions, setLoadedSessions] = useState(() => [session]);
  const sessions = useMemo(
    () =>
      loadedSessions.map((loaded) => {
        const live = data.agentSessions.find(({ id }) => id === loaded.id);
        return live ? mergeLoadedAgentSession(loaded, live) : loaded;
      }),
    [data.agentSessions, loadedSessions],
  );
  const mergeSessions = (received: AgentSession[]) => {
    setLoadedSessions((previous) => {
      const merged = new Map(previous.map((entry) => [entry.id, entry]));
      for (const entry of received) {
        if (entry.workspaceId === workspaceId) {
          merged.set(
            entry.id,
            mergeLoadedAgentSession(merged.get(entry.id), entry),
          );
        }
      }
      return [...merged.values()];
    });
  };
  const embedded = useMemo(() => ({ messageId }), [messageId]);
  const slashSkills = useMemo(
    () =>
      workspace?.id === data.workspace.id
        ? workspaceComposerSkills(data)
        : undefined,
    [data, workspace?.id],
  );
  return useChatFeature({
    active: true,
    agents,
    device,
    deviceOnline: deviceConnection(device) === "online",
    devices: data.devices,
    embedded,
    nativeChats: data.chats,
    onEvent: (event) => {
      if (event.type === "notice.requested") notify(event.message, event.tone);
      if (event.type === "thread.details.loaded") mergeSessions(event.sessions);
      if (event.type === "session.answered") {
        mergeSessions([event.session]);
        pending.refresh();
      }
    },
    profiles: data.agentProfiles,
    providerHealth: data.providerHealth,
    selectedChatId: id,
    sessions,
    slashSkills,
    workspace,
    workspaceId,
    workspaces: data.workspaces,
    viewerId,
  });
}
