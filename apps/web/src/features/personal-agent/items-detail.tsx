import { useItemCompletion } from "./item-completion";
import {
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Bot,
  ClipboardList,
  FileText,
  FolderOpen,
  History,
  Package,
  Pencil,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";
import type {
  PersonalAgentItem,
  PersonalAgentItemDetail,
  PersonalAgentItemStatus,
  PersonalAgentOperationSummary,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { capturePersonalAgentInbox } from "../../api";
import { markdownPreview } from "../../components/conversation/markdown-preview";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import {
  ContextHeading,
  ContextHeadingAction,
  ContextList,
  ContextRowIcon,
  ContextSection,
  ContextStaticRow,
} from "../../components/ui/context-card";
import { TextInput } from "../../components/ui/field";
import { RowMenu } from "../../components/ui/row-menu";
import { serverErrorText } from "../../lib/errors";
import { compactWhen, fullWhen } from "../../lib/time-format";
import { HomeChooser, WorkspaceName } from "./items-home";
import { whenLabel } from "./items-marks";
import {
  DeliverableDocuments,
  DeliverableRow,
} from "./item-deliverable-presentation";
import type { ItemDetailTab } from "./items-detail-pane";
import { ItemSessions, itemSessions } from "./item-sessions";
import {
  deliverableCount,
  itemDispatch,
  itemMark,
  itemRunState,
} from "./items-model";
import { personalItemActions } from "./use-personal-items";

export interface ItemDetailProps {
  assistantId?: string;
  detail: PersonalAgentItemDetail;
  needsYou?: ReactNode;
  onOpenPanel: (tab: ItemDetailTab, trigger: HTMLElement) => void;
  onOpenTrackedChat?: (sessionId: string, trigger: HTMLElement) => void;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
  /** Back to the assistant's conversation, after asking it to continue. */
  onOpenAssistant: () => void;
  /** After a change: the lists and this item read again. */
  onChanged: () => Promise<void>;
  /** After the person deleted it: the selection clears. */
  onDeleted: () => void;
  /** The assistant's runs: what is sent, held up or failed for this item. */
  operations?: PersonalAgentOperationSummary[];
}

export function ItemDetail({
  assistantId,
  detail,
  needsYou,
  onOpenPanel,
  onOpenTrackedChat,
  workspaces,
  workspacesLoaded,
  onOpenAssistant,
  onChanged,
  onDeleted,
  operations = [],
}: ItemDetailProps) {
  const { t, i18n } = useTranslation("personalAgent");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [choosingHome, setChoosingHome] = useState(false);
  const { item, events } = detail;
  const open = item.status === "open";
  const editable = open && !item.archivedAt;
  const plan = item.plan;
  const hasItemWait = item.needsYou?.some(
    ({ source }) => source === "item_wait",
  );
  const waitsOnPerson =
    open && plan?.progress === "waiting" && plan.waitingOn === "person";
  const waitingFor =
    hasItemWait || (waitsOnPerson && needsYou !== undefined)
      ? undefined
      : plan?.waitingFor;
  const nextAction = open ? plan?.nextAction : undefined;
  const mark = itemMark(item);
  const runState = itemRunState(item, operations);
  const dispatch = itemDispatch(item, operations);
  const notStarted =
    open &&
    mark.kind === "assistant" &&
    mark.state === "idle" &&
    !item.holderSessionId &&
    !item.summary &&
    !nextAction &&
    !plan?.waitingFor &&
    (!plan?.progress || plan.progress === "inbox");
  const awaitingDecision =
    item.needsYou?.some(({ source }) =>
      [
        "question",
        "decision",
        "assistant_question",
        "issue_question",
        "connector_write",
      ].includes(source),
    ) ||
    (waitsOnPerson && Boolean(plan?.waitQuestion?.choices.length)) ||
    (mark.kind === "assistant" &&
      mark.state === "asking" &&
      !item.needsYou?.length);
  // What runs now, never "in progress" on the plan's word alone.
  const workLabel =
    runState === "stalled"
      ? t("items.detail.dispatchStalled")
      : runState === "dispatchFailed"
        ? t("items.detail.dispatchFailed")
        : runState === "dispatching"
          ? t("items.detail.dispatching")
          : plan?.progress === "waiting"
            ? t("planning.progress.waiting")
            : runState === "running" || runState === "queued"
              ? t("items.detail.inProgress")
              : plan?.progress === "review" || plan?.progress === "ready"
                ? t(`planning.progress.${plan.progress}`)
                : t("items.detail.notRunning");
  const stateLabel = !open
    ? t(`items.status.${item.status}`)
    : awaitingDecision
      ? t("items.detail.awaitingDecision")
      : item.needsYou?.length || waitsOnPerson || item.owner === "person"
        ? t("items.detail.awaitingAction")
        : notStarted
          ? t("items.detail.notStartedStatus")
          : workLabel;
  const deliverables = plan?.deliverables ?? [];
  const count = deliverableCount(item);
  const workspaceId =
    item.homeWorkspaceId ||
    (item.touches?.length === 1 ? (item.touches[0] ?? "") : "");
  const due = whenLabel(item, i18n.language, t);
  const needsAttention =
    open &&
    (awaitingDecision ||
      item.needsYou?.length ||
      waitsOnPerson ||
      item.owner === "person");
  const helpers = itemSessions(item);
  const inlineHelpers = helpers.slice(0, 3);

  const run = async (change: () => Promise<unknown>): Promise<boolean> => {
    setPending(true);
    setActionError("");
    try {
      await change();
      await onChanged();
      return true;
    } catch (reason) {
      setActionError(serverErrorText(reason));
      return false;
    } finally {
      setPending(false);
    }
  };

  const completion = useItemCompletion(async (target, reason) => {
    await personalItemActions.setStatus(assistantId, target, "done", reason);
    // The dialog closes once the status is saved; the refresh follows on its own.
    void Promise.resolve(onChanged()).catch((error: unknown) =>
      setActionError(serverErrorText(error)),
    );
  }, setActionError);
  const setStatus = (status: PersonalAgentItemStatus) => {
    if (status === "done") completion.request(item);
    else
      void run(() => personalItemActions.setStatus(assistantId, item, status));
  };
  const setArchived = (archived: boolean) =>
    run(() => personalItemActions.setArchived(assistantId, item, archived));
  const changeHome = (workspaceId: string) =>
    run(() => personalItemActions.setHome(assistantId, item, workspaceId));
  const chooseHome = async (workspaceId: string) => {
    if (workspaceId === item.homeWorkspaceId || (await changeHome(workspaceId)))
      setChoosingHome(false);
  };
  const changeOwner = () =>
    run(() =>
      personalItemActions.setOwner(
        assistantId,
        item,
        item.owner === "person" ? "assistant" : "person",
      ),
    );

  const startEditing = () => {
    setDraft(item.text);
    setEditing(true);
  };
  const saveText = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (
      text === item.text ||
      (await run(() => personalItemActions.setText(assistantId, item, text)))
    )
      setEditing(false);
  };

  const askAssistant = async (
    prompt: "planning.continuePrompt" | "items.deliverables.requestPrompt",
  ) => {
    setPending(true);
    setActionError("");
    try {
      await capturePersonalAgentInbox(assistantId, {
        text: t(prompt, { id: item.id, text: item.text }),
        messageId: crypto.randomUUID(),
      });
      onOpenAssistant();
    } catch (reason) {
      setActionError(serverErrorText(reason));
    } finally {
      setPending(false);
    }
  };

  const remove = async () => {
    setPending(true);
    setActionError("");
    try {
      await personalItemActions.remove(assistantId, item);
      onDeleted();
    } catch (reason) {
      setActionError(serverErrorText(reason));
    } finally {
      setPending(false);
    }
  };

  const openTab =
    (tab: ItemDetailTab) => (event: MouseEvent<HTMLButtonElement>) =>
      onOpenPanel(tab, event.currentTarget);

  return (
    <article aria-label={t("items.detail.label")} className="min-w-0">
      {completion.dialog}
      {needsYou}
      <header className="grid min-w-0 gap-1.5 border-b border-line px-3 py-3">
        <div className="flex min-w-0 items-start gap-2">
          <h3
            className="line-clamp-3 min-w-0 flex-1 text-base leading-snug font-semibold text-ink wrap-anywhere"
            title={item.text}
          >
            {item.text}
          </h3>
          <RowMenu
            disabled={pending || completion.busyId === item.id}
            items={[
              ...statusMenuItems(
                item,
                t,
                (status) => void setStatus(status),
                (archived) => void setArchived(archived),
              ),
              {
                key: "edit",
                label: t("items.detail.edit"),
                icon: <Pencil aria-hidden="true" size={15} />,
                onSelect: startEditing,
              },
              ...(open
                ? [
                    {
                      key: "continue",
                      label: t("items.detail.askContinue"),
                      icon: <Sparkles aria-hidden="true" size={15} />,
                      onSelect: () =>
                        void askAssistant("planning.continuePrompt"),
                    },
                  ]
                : []),
              ...(open && !item.archivedAt
                ? [
                    {
                      key: "home",
                      label: t("items.detail.changeHome"),
                      icon: <FolderOpen aria-hidden="true" size={15} />,
                      onSelect: () => setChoosingHome(true),
                    },
                  ]
                : []),
              {
                key: "owner",
                label:
                  item.owner === "person"
                    ? t("items.detail.changeToAssistant")
                    : t("items.detail.changeToMe"),
                icon:
                  item.owner === "person" ? (
                    <Bot aria-hidden="true" size={15} />
                  ) : (
                    <User aria-hidden="true" size={15} />
                  ),
                onSelect: () => void changeOwner(),
              },
              {
                key: "delete",
                label: t("items.detail.delete"),
                icon: <Trash2 aria-hidden="true" size={15} />,
                tone: "danger" as const,
                confirm: {
                  title: t("items.detail.deleteTitle", { text: item.text }),
                  body: t("items.detail.deleteBody"),
                  action: t("items.detail.deleteAction"),
                },
                onSelect: () => void remove(),
              },
            ]}
            label={t("items.detail.moreFor", { text: item.text })}
          />
        </div>
        {editing ? (
          <form
            className="flex min-w-0 flex-wrap justify-end gap-2"
            onSubmit={saveText}
          >
            <TextInput
              aria-label={t("items.detail.title")}
              autoFocus
              className="min-w-0 basis-full"
              disabled={pending}
              onChange={(event) => setDraft(event.target.value)}
              tone="boxed"
              value={draft}
            />
            <Button disabled={pending} size="sm" type="submit">
              {pending ? t("items.detail.saving") : t("items.detail.save")}
            </Button>
            <Button
              disabled={pending}
              onClick={() => setEditing(false)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("items.detail.cancel")}
            </Button>
          </form>
        ) : null}
        {choosingHome ? (
          <HomeChooser
            home={item.homeWorkspaceId ?? ""}
            onCancel={() => setChoosingHome(false)}
            onChoose={(workspaceId) => void chooseHome(workspaceId)}
            pending={pending}
            workspaces={workspaces}
          />
        ) : null}
        {actionError ? (
          <Alert title={t("items.detail.actionFailed")} tone="error">
            {actionError}
          </Alert>
        ) : null}
        <p className="flex min-w-0 flex-wrap items-baseline gap-y-0.5 text-xs text-ink-muted">
          <span
            className={`inline-flex flex-none items-center gap-1 whitespace-nowrap ${needsAttention ? "text-warning-text" : ""}`}
          >
            <span
              aria-hidden="true"
              className={`size-2 rounded-full ${item.status === "done" ? "bg-success-text" : needsAttention ? "bg-warning-text" : "bg-ink-muted"}`}
            />
            {stateLabel}
          </span>
          <span className="inline-flex max-w-full flex-none items-center gap-1 wrap-anywhere">
            <span aria-hidden="true" className="mx-1.5">
              ·
            </span>
            <FolderOpen aria-hidden="true" className="shrink-0" size={13} />
            <WorkspaceName
              workspaceId={workspaceId}
              workspaces={workspaces}
              loaded={workspacesLoaded}
            />
          </span>
          <time
            className="min-w-0 flex-1 truncate text-ink-faint"
            dateTime={item.updatedAt}
            title={[
              t("items.detail.createdAt", { at: fullWhen(item.createdAt) }),
              t("items.detail.updatedAt", { at: fullWhen(item.updatedAt) }),
              due,
            ]
              .filter(Boolean)
              .join("\n")}
          >
            <span aria-hidden="true" className="mx-1.5">
              ·
            </span>
            {compactWhen(item.updatedAt)}
          </time>
        </p>
      </header>
      <ContextSection
        aria-label={t("items.detail.deliverables")}
        className="grid min-w-0 gap-2 border-b border-line px-3 py-3"
      >
        <ContextHeading
          compact
          className="mb-0"
          action={
            editable || deliverables.length ? (
              <ContextHeadingAction onClick={openTab("deliverables")}>
                {t("items.deliverables.editSection")}
              </ContextHeadingAction>
            ) : undefined
          }
        >
          {t("items.detail.deliverables")}
          {count ? (
            <span className="ms-1.5 font-medium tabular-nums">
              {t("items.deliverables.count", count)}
            </span>
          ) : null}
        </ContextHeading>
        {plan?.outcome ? (
          <p
            className="line-clamp-2 text-xs text-ink-muted wrap-anywhere"
            title={plan.outcome}
          >
            {t("items.deliverables.outcomeLine", { outcome: plan.outcome })}
          </p>
        ) : null}
        {deliverables.length ? (
          <ContextList className="gap-0.5">
            {deliverables.map((value) => (
              <div className="grid min-w-0 gap-1" key={value.id}>
                <DeliverableRow
                  value={value}
                  onOpen={openTab("deliverables")}
                />
                <DeliverableDocuments value={value} />
              </div>
            ))}
          </ContextList>
        ) : (
          <ContextStaticRow className="border border-dashed border-line px-2 py-2">
            <ContextRowIcon kind="background">
              <Package aria-hidden="true" size={15} />
            </ContextRowIcon>
            <div className="min-w-0 flex-1 text-sm leading-snug text-ink">
              {t("items.deliverables.empty")}
            </div>
            {editable ? (
              <Button
                disabled={pending}
                onClick={() =>
                  void askAssistant("items.deliverables.requestPrompt")
                }
                size="sm"
                variant="secondary"
              >
                {t("items.deliverables.request")}
              </Button>
            ) : null}
          </ContextStaticRow>
        )}
      </ContextSection>
      {nextAction || waitingFor ? (
        <ContextSection
          aria-label={t("items.detail.now")}
          className="grid min-w-0 gap-2 border-b border-line px-3 py-3"
        >
          <ContextHeading compact className="mb-0">
            {t("items.detail.now")}
          </ContextHeading>
          {nextAction ? (
            <CurrentText label={t("items.detail.next")} text={nextAction} />
          ) : null}
          {waitingFor ? (
            <CurrentText
              label={t("items.detail.waitingFor")}
              text={waitingFor}
            />
          ) : null}
        </ContextSection>
      ) : null}
      {helpers.length || dispatch ? (
        <ContextSection className="grid min-w-0 gap-2 border-b border-line px-3 py-3">
          <ContextHeading
            compact
            className="mb-0"
            count={helpers.length}
            action={
              helpers.length > inlineHelpers.length ? (
                <ContextHeadingAction onClick={openTab("sessions")}>
                  {t("items.detail.allSessions", { count: helpers.length })}
                </ContextHeadingAction>
              ) : undefined
            }
          >
            {t("items.detail.sessions")}
          </ContextHeading>
          <ItemSessions
            helpers={inlineHelpers}
            holderSessionId={open ? item.holderSessionId : undefined}
            onOpenTrackedChat={onOpenTrackedChat}
            dispatch={dispatch}
            assistantId={assistantId}
            onChanged={onChanged}
          />
        </ContextSection>
      ) : null}
      <ContextSection
        aria-label={t("items.detail.materials")}
        className="flex min-w-0 items-center gap-1 px-3 py-3"
      >
        <Button
          aria-label={t("items.detail.context")}
          onClick={openTab("context")}
          size="compact"
          variant="choice"
        >
          <FileText size={13} aria-hidden="true" />
          {t("items.detail.sidebarContext")}
        </Button>
        <Button onClick={openTab("execution")} size="compact" variant="choice">
          <ClipboardList size={13} aria-hidden="true" />
          {t("items.detail.execution")}
        </Button>
        <Button
          aria-label={t("items.detail.historyCount", { count: events.length })}
          onClick={openTab("history")}
          size="compact"
          variant="choice"
        >
          <History size={13} aria-hidden="true" />
          {t("items.detail.sidebarHistory")}
          <span className="text-ink-faint tabular-nums">{events.length}</span>
        </Button>
      </ContextSection>
    </article>
  );
}

function CurrentText({ label, text }: { label: string; text: string }) {
  const preview = markdownPreview(text);
  return (
    <ClampedText className="leading-snug" clamp={3} tone="ink">
      <span className="me-1 text-xs text-ink-muted">{label}</span>{" "}
      {preview?.kind === "text" ? preview.text : text}
    </ClampedText>
  );
}

function statusMenuItems(
  item: PersonalAgentItem,
  t: TFunction<"personalAgent">,
  onStatus: (status: PersonalAgentItemStatus) => void,
  onArchive: (archived: boolean) => void,
) {
  if (item.archivedAt)
    return [
      {
        key: "restore",
        label: t("items.detail.restore"),
        onSelect: () => onArchive(false),
      },
    ];
  if (item.status === "open")
    return [
      {
        key: "done",
        label: t("items.detail.complete"),
        onSelect: () => onStatus("done"),
      },
      {
        key: "drop",
        label: t("items.detail.drop"),
        onSelect: () => onStatus("dropped"),
      },
    ];
  return [
    {
      key: "reopen",
      label: t("items.detail.reopen"),
      onSelect: () => onStatus("open"),
    },
    {
      key: "archive",
      label: t("items.detail.archive"),
      onSelect: () => onArchive(true),
    },
  ];
}
