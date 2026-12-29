import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AgentSession } from "@bd777/foundry-protocol";
import { getAgentSessionSummary, loadFoundryData } from "../api";
import type { FoundryData } from "../api-types";
import { workspaceComposerSkills } from "../components/conversation/composer-slash";
import { Alert } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/loading";
import type { ToastTone } from "../components/ui/toast";
import { useChatFeature, type ChatSideHost } from "../features/chat";
import { mergeLoadedAgentSession } from "../lib/agent-session-events";
import { serverErrorText } from "../lib/errors";
import { deviceConnection } from "../lib/device-connection";
import { currentWorkspaceAgents } from "./workspace-selectors";

interface EmbeddedChatProps {
  data: FoundryData;
  messageId?: string;
  notify: (message: string, tone?: ToastTone) => void;
  /** Beside another chat: how it closes and switches (see ChatSideHost). */
  side?: ChatSideHost;
  /** What the chat waits for the person on, as on the Chats page. */
  threadAttention?: ReactNode;
  viewerId?: string;
}

/**
 * A whole chat hosted by something other than the Chats page: read by its
 * id, with its own workspace's agents when the shell shows another.
 */
export function EmbeddedChat({
  loadFailedTitle,
  sessionId,
  ...chat
}: EmbeddedChatProps & { loadFailedTitle: string; sessionId: string }) {
  const { t } = useTranslation(["personalAgent", "common"]);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    session: AgentSession;
    workspaceData?: FoundryData;
  }>();
  const [error, setError] = useState("");
  const activeWorkspaceId = chat.data.workspace.id;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    async function load() {
      const session = await getAgentSessionSummary(sessionId, {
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
  }, [activeWorkspaceId, sessionId, attempt]);

  if (loaded)
    return (
      <EmbeddedConversation
        {...chat}
        data={
          loaded.workspaceData
            ? { ...chat.data, ...loaded.workspaceData }
            : chat.data
        }
        session={loaded.session}
      />
    );
  return (
    <div className="p-4">
      {error ? (
        <Alert
          actions={
            <>
              <Button
                size="sm"
                onClick={() => {
                  setError("");
                  setAttempt((value) => value + 1);
                }}
              >
                {t("retry")}
              </Button>
              {chat.side ? (
                <Button size="sm" onClick={chat.side.onClose}>
                  {t("common:actions.close")}
                </Button>
              ) : null}
            </>
          }
          title={loadFailedTitle}
          tone="error"
        >
          {error}
        </Alert>
      ) : (
        <Skeleton label={t("loading")} rows={3} variant="rows" />
      )}
    </div>
  );
}

/** Uses the regular chat controller with an explicit source session and no route selection. */
function EmbeddedConversation({
  data,
  messageId,
  notify,
  session,
  side,
  threadAttention,
  viewerId,
}: EmbeddedChatProps & { session: AgentSession }) {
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
  const embedded = useMemo(() => ({ messageId, side }), [messageId, side]);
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
    threadAttention,
    viewerId,
  });
}
