import { useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Bot,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  Pencil,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";
import type {
  PersonalAgentItem,
  PersonalAgentItemDetail,
  PersonalAgentItemEvent,
  PersonalAgentItemPlan,
  PersonalAgentItemPlanChoice,
  PersonalAgentItemStatus,
  PersonalAgentOperation,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { capturePersonalAgentInbox } from "../../api";
import { MarkdownContent } from "../../components/conversation/markdown-content";
import { markdownPreview } from "../../components/conversation/markdown-preview";
import { Alert } from "../../components/ui/alert";
import { ClampedText } from "../../components/ui/clamped-text";
import { Button } from "../../components/ui/button";
import {
  ContextCard,
  ContextHeading,
  ContextLinkRow,
  ContextRow,
  ContextSection,
  ContextList,
  ContextRowCopy,
} from "../../components/ui/context-card";
import { Dialog } from "../../components/ui/dialog";
import { TextInput } from "../../components/ui/field";
import { RowMenu } from "../../components/ui/row-menu";
import { serverErrorText } from "../../lib/errors";
import { chatHref } from "../../lib/in-app-navigation";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import { ItemPlan } from "./person-list-plan";
import { ItemHistory } from "./items-history";
import { FollowingLink, HomeChooser, WorkspaceName } from "./items-home";
import {
  helperStatusLabel,
  originLabel,
  statusWords,
  whenLabel,
} from "./items-marks";
import { itemMark, shortWhen } from "./items-model";
import { personalItemActions } from "./use-personal-items";

export interface ItemDetailProps {
  assistantId?: string;
  detail: PersonalAgentItemDetail;
  needsYou?: ReactNode;
  onOpenTrackedChat?: (sessionId: string, trigger: HTMLElement) => void;
  /** The open items, for a plan's dependencies. */
  items: PersonalAgentItem[];
  operations: PersonalAgentOperation[];
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
  /** Back to the assistant's conversation, after asking it to continue. */
  onOpenAssistant: () => void;
  /** After a change: the lists and this item read again. */
  onChanged: () => Promise<void>;
  /** After the person deleted it: the selection clears. */
  onDeleted: () => void;
}

/**
 * The item’s status and actions stay above the scrolling detail. Requests
 * lead, followed by the current state, conversations, plan and history.
 */
export function ItemDetail({
  assistantId,
  detail,
  needsYou,
  onOpenTrackedChat,
  items,
  operations,
  workspaces,
  workspacesLoaded,
  onOpenAssistant,
  onChanged,
  onDeleted,
}: ItemDetailProps) {
  const { t, i18n } = useTranslation("personalAgent");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [choosingHome, setChoosingHome] = useState(false);

  const [panel, setPanel] = useState<"details" | "history" | "sessions">();
  const { item, events } = detail;
  const touches = item.touches?.filter(
    (id) =>
      workspacesLoaded || workspaces.some((workspace) => workspace.id === id),
  );
  const open = item.status === "open";
  const hasItemWait = item.needsYou?.some(
    ({ source }) => source === "item_wait",
  );
  const waitsOnPerson =
    open &&
    item.plan?.progress === "waiting" &&
    item.plan.waitingOn === "person";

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

  const setStatus = (status: PersonalAgentItemStatus) =>
    run(() => personalItemActions.setStatus(assistantId, item, status));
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

  // The plan's own save throws on failure, so the plan shows the error itself.
  const savePlan = async (
    target: PersonalAgentItem,
    plan: PersonalAgentItemPlan,
  ) => {
    await personalItemActions.setPlan(assistantId, target, choiceOf(plan));
    await onChanged();
  };

  // The same prompt the row sent before: the person asks, the assistant continues.
  const askToContinue = async () => {
    setPending(true);
    setActionError("");
    try {
      await capturePersonalAgentInbox(assistantId, {
        text: t("planning.continuePrompt", { id: item.id, text: item.text }),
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

  // Only a channel names someone else; the person's own web and self-chat items need no source line.
  const origin = item.origin?.kind === "channel" ? originLabel(item, t) : "";
  const quoteShown =
    Boolean(item.quote?.trim()) && item.quote?.trim() !== item.text.trim();
  const language = i18n.language;
  const sorted = [...events].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );
  const decided = decisionsOf(sorted);
  const hasHistory = sorted.some((event) => event.kind !== "created");
  const acceptance = item.plan?.acceptance ?? [];
  const infoParts: ReactNode[] = [
    ...statusWords(item, t),
    whenLabel(item, language, t),
    open && item.holderSessionId ? (
      <FollowingLink key="holder" sessionId={item.holderSessionId} />
    ) : (
      ""
    ),
  ];
  return (
    <article aria-label={t("items.detail.label")} className="min-w-0">
      <header className="sticky top-0 z-1 grid min-w-0 gap-2 border-b border-line bg-surface pb-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm text-ink-muted [&>span:first-child]:font-semibold [&>span:first-child]:text-ink">
            {joinParts(infoParts)}
          </p>
          <RowMenu
            disabled={pending}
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
                      onSelect: () => void askToContinue(),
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
        {touches?.length ? (
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs wrap-anywhere">
            <span className="text-ink-muted">{t("items.home.touches")}</span>
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
              {joinParts(
                touches.map((workspaceId) => (
                  <WorkspaceName
                    key={workspaceId}
                    workspaceId={workspaceId}
                    workspaces={workspaces}
                  />
                )),
              )}
            </span>
          </p>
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
      </header>
      <ContextCard className="mt-3 shadow-none">
        <ContextSection className="grid min-w-0 gap-2 px-3 py-3">
          <ContextHeading className="mb-0">
            {t("items.detail.overview")}
          </ContextHeading>
          <dl className="grid min-w-0 gap-2">
            <DetailField label={t("items.detail.purpose")}>
              <p className="line-clamp-2 text-sm text-ink wrap-anywhere">
                {item.text}
              </p>
            </DetailField>
            {item.homeWorkspaceId ? (
              <DetailField label={t("items.detail.workspace")}>
                <WorkspaceName
                  workspaceId={item.homeWorkspaceId}
                  workspaces={workspaces}
                  loaded={workspacesLoaded}
                />
              </DetailField>
            ) : null}
            {acceptance.length ? (
              <DetailField label={t("items.detail.deliverables")}>
                <ul className="grid min-w-0 gap-1">
                  {acceptance.slice(0, 3).map((criterion, index) => (
                    <li
                      className="line-clamp-1 text-sm text-ink wrap-anywhere"
                      key={index}
                    >
                      {plainPreview(criterion) || criterion}
                    </li>
                  ))}
                </ul>
              </DetailField>
            ) : null}
          </dl>
          <SidebarEntry
            onClick={() => setPanel("details")}
            title={t("items.detail.fullDetails")}
            preview={plainPreview(item.summary)}
          />
        </ContextSection>
        {needsYou}
        <ItemOverview
          item={item}
          onAskContinue={() => void askToContinue()}
          pending={pending}
          waitingFor={
            hasItemWait || (waitsOnPerson && needsYou !== undefined)
              ? undefined
              : item.plan?.waitingFor
          }
          onOpenDetails={() => setPanel("details")}
          onOpenSessions={() => setPanel("sessions")}
        />
        {hasHistory ? (
          <ContextSection className="grid min-w-0 gap-2 px-3 py-3">
            <ContextHeading className="mb-0">
              {t("items.detail.activity")}
            </ContextHeading>
            <SidebarEntry
              onClick={() => setPanel("history")}
              title={t("items.detail.history", { count: sorted.length })}
            />
          </ContextSection>
        ) : null}
      </ContextCard>
      <Dialog
        description={item.text}
        onClose={() => setPanel(undefined)}
        open={panel !== undefined}
        size="wide"
        title={t(
          panel === "history"
            ? "items.detail.activity"
            : panel === "sessions"
              ? "items.detail.sessions"
              : "items.detail.fullDetails",
        )}
      >
        {panel === "history" ? (
          <ItemHistory
            item={item}
            sorted={sorted}
            language={language}
            t={t}
            workspaces={workspaces}
            workspacesLoaded={workspacesLoaded}
          />
        ) : panel === "sessions" ? (
          <ItemSessions
            helpers={item.helpers}
            onOpenTrackedChat={onOpenTrackedChat}
          />
        ) : panel === "details" ? (
          <div className="grid min-w-0 gap-5">
            {acceptance.length ? (
              <ReadingSection title={t("items.detail.deliverables")}>
                <ul className="grid list-disc gap-1.5 ps-5 text-sm wrap-anywhere">
                  {acceptance.map((criterion, index) => (
                    <li key={index}>{criterion}</li>
                  ))}
                </ul>
              </ReadingSection>
            ) : null}
            {item.summary ? (
              <ReadingSection title={t("items.detail.context")}>
                <MarkdownContent className="text-sm">
                  {item.summary}
                </MarkdownContent>
              </ReadingSection>
            ) : null}
            {quoteShown || origin ? (
              <ReadingSection title={t("items.detail.originalRequest")}>
                {quoteShown ? (
                  <blockquote className="whitespace-pre-wrap text-sm wrap-anywhere">
                    {item.quote}
                  </blockquote>
                ) : null}
                {origin ? (
                  <p className="text-xs text-ink-muted">{origin}</p>
                ) : null}
              </ReadingSection>
            ) : null}
            {item.plan?.nextAction || item.plan?.waitingFor ? (
              <ReadingSection title={t("items.detail.progress")}>
                <dl className="grid min-w-0 gap-2 text-sm whitespace-pre-wrap wrap-anywhere">
                  {item.plan.nextAction ? (
                    <DetailField label={t("items.detail.next")}>
                      {item.plan.nextAction}
                    </DetailField>
                  ) : null}
                  {item.plan.waitingFor ? (
                    <DetailField label={t("items.detail.waitingFor")}>
                      {item.plan.waitingFor}
                    </DetailField>
                  ) : null}
                </dl>
              </ReadingSection>
            ) : null}
            {item.plan ? (
              <ReadingSection title={t("items.detail.execution")}>
                <ItemPlan
                  className="ps-0 justify-items-start"
                  detailsOpen
                  itemChoice
                  assistantId={assistantId}
                  item={item}
                  items={items}
                  onRefresh={onChanged}
                  onSave={open ? savePlan : undefined}
                  operations={operations}
                />
              </ReadingSection>
            ) : null}
            {decided.length ? (
              <ReadingSection title={t("items.detail.decisions")}>
                <ItemDecisions decided={decided} language={language} t={t} />
              </ReadingSection>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </article>
  );
}

/**
 * The plan's draft as the person's choice: route and dependencies. The home
 * has its own control, so a plan save never moves the item.
 */
function choiceOf(plan: PersonalAgentItemPlan): PersonalAgentItemPlanChoice {
  return {
    route: plan.route?.kind,
    dependencies: plan.dependencies,
  };
}

/** The decisions the person made on the item, oldest first. */
function decisionsOf(events: PersonalAgentItemEvent[]) {
  return events.filter(
    (event) => event.kind === "decided" && event.detail?.decision,
  );
}

/** Parts on one line, separated by a middle dot; empty parts are skipped. Their container is a flex row. */
function joinParts(parts: ReactNode[]): ReactNode {
  return parts
    .filter((part) => part !== "" && part !== null && part !== undefined)
    .map((part, index) => (
      // Each part is a flex item carrying its own separator, so a line break never leaves a dot behind.
      <span className="min-w-0 wrap-anywhere" key={index}>
        {index ? "· " : null}
        {part}
      </span>
    ));
}

function ItemSessions({
  helpers,
  onOpenTrackedChat,
}: {
  helpers: PersonalAgentItem["helpers"];
  onOpenTrackedChat: ItemDetailProps["onOpenTrackedChat"];
}) {
  const { t } = useTranslation("personalAgent");
  const rows = helpers.map((helper) => (
    <ContextLinkRow
      key={helper.sessionId}
      href={chatHref(helper.sessionId, helper.workspaceId)}
      rel="noopener"
      target={helper.personTracked && onOpenTrackedChat ? undefined : "_blank"}
      title={helper.title}
      onClick={(event) => {
        if (
          !helper.personTracked ||
          !onOpenTrackedChat ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        onOpenTrackedChat(helper.sessionId, event.currentTarget);
      }}
    >
      <ContextRowCopy
        detail={[
          helper.personTracked ? t("items.helper.trackedChat") : undefined,
          helper.project,
          helperStatusLabel(helper.status, t),
          relativeWhen(helper.startedAt),
        ]
          .filter(Boolean)
          .join(" · ")}
        title={helper.title || t("items.helper.unnamed")}
      />
      <ExternalLink
        aria-hidden="true"
        className="flex-none text-ink-faint"
        size={14}
      />
    </ContextLinkRow>
  ));
  return <ContextList className="gap-1">{rows}</ContextList>;
}

function ItemOverview({
  item,
  onAskContinue,
  pending,
  waitingFor,
  onOpenDetails,
  onOpenSessions,
}: {
  onOpenDetails: () => void;
  onOpenSessions: () => void;
  item: PersonalAgentItem;
  onAskContinue: () => void;
  pending: boolean;
  waitingFor?: string;
}) {
  const { t } = useTranslation("personalAgent");
  const plan = item.plan;
  const open = item.status === "open";
  const progress =
    plan?.progress && plan.progress !== "inbox"
      ? t(`planning.progress.${plan.progress}` as never)
      : "";
  const nextAction = open ? plan?.nextAction : undefined;
  const hasFields = Boolean(progress || nextAction || waitingFor);
  const mark = itemMark(item);
  const notStarted =
    open &&
    mark.kind === "assistant" &&
    mark.state === "idle" &&
    !item.holderSessionId &&
    !item.summary &&
    !hasFields &&
    !item.plan?.waitingFor;
  if (!hasFields && !notStarted && !item.helpers.length) return null;
  return (
    <ContextSection className="grid min-w-0 gap-2 px-3 py-3">
      <ContextHeading className="mb-0">
        {t("items.detail.currentProgress")}
      </ContextHeading>
      {hasFields ? (
        <dl className="grid min-w-0 gap-2">
          {progress ? (
            <DetailField label={t("items.detail.progress")}>
              <p className="text-sm text-ink">{progress}</p>
            </DetailField>
          ) : null}
          {nextAction ? (
            <DetailField label={t("items.detail.next")}>
              <p className="line-clamp-2 text-sm wrap-anywhere">
                {plainPreview(nextAction) || nextAction}
              </p>
            </DetailField>
          ) : null}
          {waitingFor ? (
            <DetailField label={t("items.detail.waitingFor")}>
              <p className="line-clamp-2 text-sm wrap-anywhere">
                {plainPreview(waitingFor) || waitingFor}
              </p>
            </DetailField>
          ) : null}
        </dl>
      ) : null}
      {notStarted ? (
        <div className="grid justify-items-start gap-2">
          <p className="text-sm text-ink-muted">
            {t("items.detail.notStarted")}
          </p>
          <Button
            disabled={pending}
            onClick={onAskContinue}
            size="sm"
            variant="secondary"
          >
            {t("items.detail.askContinue")}
          </Button>
        </div>
      ) : null}
      {nextAction || waitingFor ? (
        <SidebarEntry
          onClick={onOpenDetails}
          title={t("items.detail.progressDetails")}
        />
      ) : null}
      {item.helpers.length ? (
        <SidebarEntry
          onClick={onOpenSessions}
          title={t("items.detail.sessions")}
          preview={item.helpers[0]?.title}
        />
      ) : null}
    </ContextSection>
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

function plainPreview(value?: string) {
  if (!value) return undefined;
  const preview = markdownPreview(value);
  return preview?.kind === "text" ? preview.text : undefined;
}

function SidebarEntry({
  onClick,
  title,
  preview,
}: {
  onClick: () => void;
  title: string;
  preview?: string;
}) {
  return (
    <ContextRow aria-haspopup="dialog" onClick={onClick}>
      <ContextRowCopy title={title} detail={preview} />
      <ChevronRight
        aria-hidden="true"
        className="shrink-0 text-ink-faint"
        size={14}
      />
    </ContextRow>
  );
}

function ReadingSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="grid min-w-0 gap-2 text-sm">
      <ContextHeading className="mb-0">{title}</ContextHeading>
      {children}
    </section>
  );
}

function DetailField({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-2">
      <dt className="text-xs font-semibold text-ink-muted">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

/**
 * The person's decisions on the item, oldest first, each with their own words;
 * one a later decision superseded is struck through.
 */
function ItemDecisions({
  decided,
  language,
  t,
}: {
  decided: PersonalAgentItemEvent[];
  language: string;
  t: TFunction<"personalAgent">;
}) {
  const superseded = new Set(
    decided.map((event) => event.detail?.supersedes).filter(Boolean),
  );
  return (
    <ol className="grid gap-2.5 text-sm">
      {decided.map((event) => {
        const replaced = superseded.has(event.id);
        return (
          <li
            className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2"
            key={event.id}
          >
            <time
              className="pt-0.5 text-xs text-ink-faint tabular-nums"
              dateTime={event.at}
              title={fullWhen(event.at)}
            >
              {shortWhen(event.at, language)}
            </time>
            <div className="grid min-w-0 gap-0.5">
              <ClampedText
                className={
                  replaced ? "text-ink-faint line-through" : "text-ink"
                }
                clamp={3}
              >
                {event.detail?.decision ?? ""}
              </ClampedText>
              {replaced ? (
                <span className="text-xs text-ink-faint">
                  {t("items.detail.decisionSuperseded")}
                </span>
              ) : null}
              {event.detail?.quote ? (
                <ClampedText className="text-xs text-ink-muted" clamp={2}>
                  {t("items.detail.decisionQuote", {
                    quote: event.detail.quote,
                  })}
                </ClampedText>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
