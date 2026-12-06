import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, PanelRight } from "lucide-react";
import type {
  DeviceProjection,
  PersonalAgent,
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { getPersonalAgent } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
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
  onOpenTrackedChat?: (sessionId: string, trigger: HTMLElement) => void;
  refreshItem: () => Promise<void>;
  sidebarCollapsed: boolean;
  workspaces: WorkspaceProjection[];
  children: (
    openSource: (sessionId: string, messageId: string) => boolean,
  ) => ReactNode;
}

const detailsPreferenceKey = "foundry:items:details-column-open";

function useInlineDetails(sidebarCollapsed: boolean) {
  // Allow 560px for the chat alongside the 312px list, 352px details
  // column, and shell chrome (262px or 64px sidebar, plus the surface margin).
  const query = `(min-width: ${sidebarCollapsed ? 1298 : 1496}px)`;
  const [matches, setMatches] = useState(
    () => window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

async function notify(message: string, tone?: ToastTone) {
  toast({ title: message, tone });
}

export function ItemConversation({
  assistantId,
  devices,
  item,
  onBack,
  onOpenTrackedChat,
  refreshItem,
  sidebarCollapsed,
  workspaces,
  children,
}: ItemConversationProps) {
  const { t } = useTranslation("personalAgent");
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<{ agent?: PersonalAgent; error?: string }>();
  const agent = load?.agent;
  const conversation = useAssistantConversation(
    agent?.id,
    agent?.workspaceId ?? "",
    agent?.formerWorkspaceIds,
    item.id,
    Boolean(item.archivedAt),
  );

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

  const inline = useInlineDetails(sidebarCollapsed);
  const [columnOpen, setColumnOpen] = useState(
    () => window.localStorage.getItem(detailsPreferenceKey) !== "false",
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sourceMessage, setSourceMessage] = useState("");
  const details = children((sessionId, messageId) => {
    if (
      !conversation.sessionIds.has(sessionId) ||
      !conversation.lines.some(
        (line) => line.id === messageId || line.clientId === messageId,
      )
    )
      return false;
    setSheetOpen(false);
    setSourceMessage(messageId);
    return true;
  });
  const open = inline ? columnOpen : sheetOpen;
  const [turnOutlineHost, setTurnOutlineHost] = useState<HTMLDivElement | null>(
    null,
  );

  useEffect(() => {
    if (inline) setSheetOpen(false);
  }, [inline]);

  const toggleDetails = () => {
    if (inline) {
      setColumnOpen(!columnOpen);
      window.localStorage.setItem(detailsPreferenceKey, String(!columnOpen));
    } else {
      setSheetOpen(!sheetOpen);
    }
  };
  const toggle = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const detailsLabel = t("items.detail.label");
  const unavailable =
    !assistantId || (load && !agent) || conversation.state === "failed";
  const error = load?.error ?? conversation.error;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section
        aria-label={t("items.chat.label")}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <ItemPaneHeader onBack={onBack} title={item.text}>
          <div className="contents" ref={setTurnOutlineHost} />
          {!unavailable ? (
            <Button
              aria-controls={open ? detailsId : undefined}
              aria-expanded={open}
              aria-haspopup={inline ? undefined : "dialog"}
              className="flex-none"
              onClick={toggleDetails}
              ref={toggle}
              size="sm"
              variant={open ? "secondary" : "ghost"}
            >
              <PanelRight aria-hidden="true" size={16} />
              {detailsLabel}
            </Button>
          ) : null}
        </ItemPaneHeader>
        {unavailable ? (
          <div className="grid min-h-0 min-w-0 content-start gap-4 overflow-y-auto px-4 py-3">
            <Alert
              title={
                error
                  ? t("conversation.loadFailed")
                  : t("items.chat.assistantRequired")
              }
              tone={error ? "error" : "warning"}
            >
              {error ? (
                <>
                  <p>{error}</p>
                  <Button
                    onClick={() => {
                      if (agent) {
                        void conversation.retry();
                      } else {
                        setLoad(undefined);
                        setAttempt((current) => current + 1);
                      }
                    }}
                    size="sm"
                  >
                    {t("retry")}
                  </Button>
                </>
              ) : null}
            </Alert>
            {details}
          </div>
        ) : agent ? (
          <AssistantConversation
            agent={agent}
            conversation={conversation}
            devices={devices}
            focusMessageId={sourceMessage}
            onMessageFocused={() => setSourceMessage("")}
            onOpenTrackedChat={onOpenTrackedChat}
            itemId={item.id}
            knownItems={[item]}
            notify={notify}
            readOnly={Boolean(item.archivedAt)}
            turnOutlineHost={turnOutlineHost}
            workspaces={workspaces}
          />
        ) : (
          <div className="p-4">
            <Skeleton label={t("loading")} rows={3} />
          </div>
        )}
      </section>
      {!unavailable && open ? (
        inline ? (
          <aside
            aria-label={detailsLabel}
            className="flex w-[352px] min-h-0 flex-none flex-col border-s border-line"
            id={detailsId}
          >
            <h3 className="flex h-12 flex-none items-center border-b border-line px-4 text-sm font-semibold text-ink">
              {detailsLabel}
            </h3>
            <div className="min-h-0 overflow-y-auto px-4 py-3">{details}</div>
          </aside>
        ) : (
          <Dialog
            bodyClassName="px-4 py-3"
            contentId={detailsId}
            onClose={() => setSheetOpen(false)}
            returnFocusTo={toggle.current}
            side="right"
            title={detailsLabel}
          >
            {details}
          </Dialog>
        )
      ) : null}
    </div>
  );
}

export function ItemPaneHeader({
  title,
  onBack,
  children,
}: {
  title?: string;
  onBack: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const back = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // Hidden in the desktop layout, so focus stays on the selected list row.
    back.current?.focus();
  }, []);

  return (
    <header className="flex h-12 min-w-0 flex-none items-center gap-2 border-b border-line px-4 max-sidebar:px-2">
      <Button
        aria-label={t("items.detail.back")}
        className="flex-none sidebar:hidden"
        onClick={onBack}
        ref={back}
        size="icon"
        variant="ghost"
      >
        <ChevronLeft aria-hidden="true" size={18} />
      </Button>
      <h2
        className="min-w-0 flex-1 truncate text-base font-semibold text-ink"
        title={title}
      >
        {title}
      </h2>
      {children}
    </header>
  );
}
