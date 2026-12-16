import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, PanelRight } from "lucide-react";
import type {
  DeviceProjection,
  PersonalAgent,
  PersonalAgentItem,
  PersonalAgentItemDetail,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { ChatDetailSplitPane } from "../../components/conversation/chat-detail-split-pane";
import { itemDetailLabel, type ItemDetailTab } from "./items-detail-pane";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Skeleton } from "../../components/ui/loading";
import { toast, type ToastTone } from "../../components/ui/toast";
import { serverErrorText } from "../../lib/errors";
import { assistantOverview, useLive, useLiveRefresh } from "../../live";
import { AssistantConversation } from "./assistant-conversation";
import { useAssistantConversation } from "./use-assistant-conversation";
import { useItemAnswerSeen } from "./use-item-answer-seen";
import {
  fileTargetName,
  WorkspaceFileOpenerProvider,
  type WorkspaceFileTarget,
} from "../../components/workspace/workspace-file-preview";

interface ItemConversationProps {
  assistantId?: string;
  devices: DeviceProjection[];
  /** The Assistant home message the item came from, when it did. */
  homeMessage?: PersonalAgentItemDetail["homeMessage"];
  item: PersonalAgentItem;
  /** The person saw the item's answers: shown at once, before the server says so. */
  onAnswerSeen?: (itemId: string) => void;
  onBack: () => void;
  onOpenTrackedChat?: (sessionId: string, trigger: HTMLElement) => void;
  refreshItem: () => Promise<void>;
  sidebarCollapsed: boolean;
  workspaces: WorkspaceProjection[];
  children: (
    openSource: (sessionId: string, messageId: string) => boolean,
    openPanel: (tab: ItemDetailTab, trigger: HTMLElement) => void,
  ) => ReactNode;
  renderPanel: (
    tab: ItemDetailTab,
    onTab: (tab: ItemDetailTab) => void,
    onClose: () => void,
    insideDialog: boolean,
    file: WorkspaceFileTarget | undefined,
    onDismiss: () => void,
  ) => ReactNode;
}

const detailsPreferenceKey = "foundry:items:details-column-open";

function useInlineDetails(sidebarCollapsed: boolean) {
  // Allow 560px for the chat alongside the 312px list, 340px details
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
  homeMessage,
  item,
  onAnswerSeen,
  onBack,
  onOpenTrackedChat,
  refreshItem,
  sidebarCollapsed,
  workspaces,
  children,
  renderPanel,
}: ItemConversationProps) {
  const { t } = useTranslation("personalAgent");
  const overview = useLive(
    assistantOverview,
    { assistantId },
    { enabled: Boolean(assistantId) },
  );
  const refreshOverview = useLiveRefresh(assistantOverview, { assistantId });
  const agent = overview.data?.agent;
  const load: { agent?: PersonalAgent; error?: string } | undefined =
    overview.data
      ? { agent }
      : overview.error
        ? { error: serverErrorText(overview.error) }
        : undefined;
  const conversation = useAssistantConversation(
    // The item names its assistant: its conversation is read beside the
    // assistant's own read, not after it.
    agent?.id ?? assistantId,
    agent?.workspaceId ?? "",
    agent?.formerWorkspaceIds,
    item.id,
    Boolean(item.archivedAt),
  );

  const updating = conversation.working || conversation.waitingInbox.length > 0;
  const turnId = conversation.latestTurnId;
  const seenTurn = useRef<{
    itemId?: string;
    turnId?: string;
    updating?: boolean;
  }>({});
  useEffect(() => {
    // A turn can write its summary and plan before it emits a final answer:
    // read the item again when one starts running, when a new one shows up
    // and when one ends; the item's own writes (the server announces them)
    // and its sessions' events keep it current in between. The turn the
    // conversation shows on opening the item is not new: the item was just
    // read (DEV-395, every switch read it twice).
    const previous = seenTurn.current;
    seenTurn.current = { itemId: item.id, turnId, updating };
    const sameItem = previous.itemId === item.id;
    // A first turn only appears while it runs (updating); the first turn id
    // seen is the conversation loading.
    const newTurn =
      sameItem &&
      Boolean(previous.turnId) &&
      Boolean(turnId) &&
      previous.turnId !== turnId;
    const ended = sameItem && Boolean(previous.updating) && !updating;
    if (!updating && !newTurn && !ended) return;
    void refreshItem();
  }, [item.id, refreshItem, turnId, updating]);

  const inline = useInlineDetails(sidebarCollapsed);
  const [columnOpen, setColumnOpen] = useState(
    () => window.localStorage.getItem(detailsPreferenceKey) !== "false",
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sourceMessage, setSourceMessage] = useState("");
  const [tab, setTab] = useState<ItemDetailTab>();
  const [file, setFile] = useState<WorkspaceFileTarget>();
  const readingOpen = tab !== undefined;
  const drawerBack = useRef<HTMLButtonElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelOpener = useRef<HTMLElement | null>(null);
  // A document opened from another tab (a deliverable's evidence) closes
  // back to that tab.
  const [fileReturn, setFileReturn] = useState<ItemDetailTab>();
  const closePanel = () => {
    setTab(tab === "file" ? fileReturn : undefined);
    setFileReturn(undefined);
  };
  // Closing the details, or leaving them for a message, leaves no tab
  // behind: they open again on the sidebar.
  const dismissPanel = () => {
    setTab(undefined);
    setFileReturn(undefined);
  };
  const openPanel = (tab: ItemDetailTab, trigger: HTMLElement) => {
    panelOpener.current = trigger;
    setTab(tab);
  };
  useLayoutEffect(() => {
    if (readingOpen) {
      drawerBack.current?.focus();
    } else if (panelOpener.current) {
      const trigger = panelOpener.current;
      (trigger.isConnected ? trigger : toggle.current)?.focus();
      panelOpener.current = null;
    }
  }, [readingOpen]);
  const details = children((sessionId, messageId) => {
    if (
      !conversation.sessionIds.has(sessionId) ||
      !conversation.lines.some(
        (line) => line.id === messageId || line.clientId === messageId,
      )
    )
      return false;
    setSheetOpen(false);
    dismissPanel();
    setSourceMessage(messageId);
    return true;
  }, openPanel);
  const open = inline ? columnOpen : sheetOpen;
  // A document opens in the details panel, which opens for it when closed.
  const openFile = (target: WorkspaceFileTarget, trigger: HTMLElement) => {
    setFile(target);
    if (tab === "file") {
      // A document opened from the one on show replaces it: Back still
      // returns where the first one was opened from, focus to its opener.
      return;
    }
    setFileReturn(tab);
    openPanel("file", trigger);
    if (inline) setColumnOpen(true);
    else setSheetOpen(true);
  };
  const [turnOutlineHost, setTurnOutlineHost] = useState<HTMLDivElement | null>(
    null,
  );

  useEffect(() => {
    setSheetOpen(false);
    dismissPanel();
    panelOpener.current = null;
  }, [inline]);

  const toggleDetails = () => {
    if (open) dismissPanel();
    if (inline) {
      setColumnOpen(!columnOpen);
      window.localStorage.setItem(detailsPreferenceKey, String(!columnOpen));
    } else {
      setSheetOpen(!sheetOpen);
    }
  };
  const detailsId = useId();
  const detailsLabel = t("items.detail.label");
  const unavailable =
    !assistantId || (load && !agent) || conversation.state === "failed";
  useItemAnswerSeen(item, !unavailable && Boolean(agent), onAnswerSeen);
  const error = load?.error ?? conversation.error;

  const showInline = Boolean(!unavailable && inline && open);

  return (
    <WorkspaceFileOpenerProvider open={openFile}>
      <ChatDetailSplitPane
        detail={
          showInline && tab
            ? renderPanel(tab, setTab, closePanel, false, file, dismissPanel)
            : undefined
        }
        detailLabel={detailsLabel}
        detailSize="reading"
      >
        <section
          aria-label={t("items.chat.label")}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <ItemPaneHeader onBack={onBack} title={item.text}>
            <div className="contents" ref={setTurnOutlineHost} />
            {!unavailable ? (
              <Button
                aria-controls={
                  open && (!inline || !tab) ? detailsId : undefined
                }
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
                          void refreshOverview().catch(() => undefined);
                        }
                      }}
                      size="sm"
                    >
                      {t("retry")}
                    </Button>
                  </>
                ) : null}
              </Alert>
              <div hidden={Boolean(tab)}>{details}</div>
              {tab
                ? renderPanel(
                    tab,
                    setTab,
                    closePanel,
                    false,
                    file,
                    dismissPanel,
                  )
                : null}
            </div>
          ) : agent ? (
            <AssistantConversation
              agent={agent}
              conversation={conversation}
              devices={devices}
              focusMessageId={sourceMessage}
              homeMessage={homeMessage}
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
        {showInline ? (
          <aside
            aria-label={detailsLabel}
            className={
              tab
                ? "hidden"
                : "min-h-0 w-[340px] min-w-0 overflow-y-auto border-s border-line"
            }
            id={detailsId}
          >
            {details}
          </aside>
        ) : null}
        {!unavailable && !inline && sheetOpen ? (
          <Dialog
            bodyClassName={
              tab
                ? "flex min-h-0 flex-1 flex-col overflow-hidden p-0 max-[700px]:p-0"
                : "p-0 max-[700px]:p-0"
            }
            contentId={detailsId}
            description={tab ? item.text : undefined}
            headerLeading={
              tab ? (
                <Button
                  aria-label={t("items.detail.backToSidebar")}
                  onClick={closePanel}
                  ref={drawerBack}
                  size="icon"
                  variant="ghost"
                >
                  <ChevronLeft aria-hidden="true" size={18} />
                </Button>
              ) : null
            }
            onClose={() => {
              if (tab) closePanel();
              else setSheetOpen(false);
            }}
            onEscapeKeyDown={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest("[data-item-inline-form]")
              ) {
                event.preventDefault();
              }
            }}
            returnFocusTo={toggle.current}
            side="right"
            title={
              tab === "file" && file
                ? fileTargetName(file)
                : tab
                  ? itemDetailLabel(tab, t)
                  : detailsLabel
            }
          >
            <div hidden={Boolean(tab)}>{details}</div>
            {tab
              ? renderPanel(tab, setTab, closePanel, true, file, dismissPanel)
              : null}
          </Dialog>
        ) : null}
      </ChatDetailSplitPane>
    </WorkspaceFileOpenerProvider>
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
