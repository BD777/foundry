import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft } from "lucide-react";
import type {
  DeviceProjection,
  PersonalAgent,
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { getPersonalAgent } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/loading";
import { toast, type ToastTone } from "../../components/ui/toast";
import { serverErrorText } from "../../lib/errors";
import { AssistantConversation } from "./assistant-conversation";
import { useAssistantConversation } from "./use-assistant-conversation";

interface ItemConversationProps {
  assistantId?: string;
  devices: DeviceProjection[];
  item: PersonalAgentItem;
  onBack: () => void;
  refreshItem: () => Promise<void>;
  workspaces: WorkspaceProjection[];
}

async function notify(message: string, tone?: ToastTone) {
  toast({ title: message, tone });
}

export function ItemConversation(props: ItemConversationProps) {
  const { t } = useTranslation("personalAgent");
  const { assistantId, item, onBack } = props;
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<
    { agent?: PersonalAgent; error?: string } | undefined
  >();
  const back = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    back.current?.focus();
  }, []);
  useEffect(() => {
    if (!assistantId) return;
    let cancelled = false;
    getPersonalAgent(assistantId).then(
      ({ agent }) => {
        if (!cancelled) setLoad({ agent });
      },
      (error: unknown) => {
        if (!cancelled) setLoad({ error: serverErrorText(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [assistantId, attempt]);

  return (
    <section
      aria-label={t("items.chat.label")}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <header className="grid min-w-0 gap-1 border-b border-line px-5.5 py-2 max-sidebar:px-4">
        <Button
          className="justify-self-start"
          onClick={onBack}
          ref={back}
          size="sm"
          variant="ghost"
        >
          <ChevronLeft aria-hidden="true" size={16} />
          {t("items.chat.back")}
        </Button>
        <h2 className="line-clamp-2 text-base font-semibold wrap-anywhere text-ink">
          {item.text}
        </h2>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {load?.agent ? (
          <ItemConversationReady
            {...props}
            agent={load.agent}
            key={JSON.stringify([load.agent.id, item.id])}
          />
        ) : (
          <div className="p-4">
            {load || !assistantId ? (
              <Alert
                title={
                  load?.error
                    ? t("conversation.loadFailed")
                    : t("items.chat.assistantRequired")
                }
                tone={load?.error ? "error" : "warning"}
              >
                {load?.error ? (
                  <>
                    <p>{load?.error}</p>
                    <Button
                      onClick={() => {
                        setLoad(undefined);
                        setAttempt((current) => current + 1);
                      }}
                      size="sm"
                    >
                      {t("retry")}
                    </Button>
                  </>
                ) : null}
              </Alert>
            ) : (
              <Skeleton label={t("loading")} rows={3} />
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function ItemConversationReady({
  agent,
  devices,
  item,
  refreshItem,
  workspaces,
}: ItemConversationProps & { agent: PersonalAgent }) {
  const conversation = useAssistantConversation(
    agent.id,
    agent.workspaceId,
    agent.formerWorkspaceIds,
    item.id,
  );
  const updating = conversation.working || conversation.waitingInbox.length > 0;
  const turnId = conversation.latestTurnId;

  useEffect(() => {
    // A turn can write its summary and plan before it emits a final answer.
    if (!updating && !turnId) return;
    void refreshItem();
    if (!updating) return;
    const timer = window.setInterval(() => void refreshItem(), 3000);
    return () => window.clearInterval(timer);
  }, [refreshItem, turnId, updating]);

  return (
    <AssistantConversation
      agent={agent}
      conversation={conversation}
      devices={devices}
      itemId={item.id}
      knownItems={[item]}
      notify={notify}
      readOnly={Boolean(item.archivedAt)}
      workspaces={workspaces}
    />
  );
}
