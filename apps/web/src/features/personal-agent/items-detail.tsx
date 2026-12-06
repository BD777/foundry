import { useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Bot,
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
import { Alert } from "../../components/ui/alert";
import { ClampedText } from "../../components/ui/clamped-text";
import { Button } from "../../components/ui/button";
import {
  ContextLinkRow,
  ContextList,
  ContextRowCopy,
} from "../../components/ui/context-card";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { TextInput } from "../../components/ui/field";
import { RowMenu } from "../../components/ui/row-menu";
import { Subheading } from "../../components/ui/subheading";
import { serverErrorText } from "../../lib/errors";
import { chatHref } from "../../lib/in-app-navigation";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import { ItemPlan } from "./person-list-plan";
import { FollowingLink, HomeChooser, WorkspaceName } from "./items-home";
import {
  helperStatusLabel,
  itemStatusLabel,
  originLabel,
  statusWords,
  whenLabel,
  workspaceLabel,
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
 * One item in full, its words first: the person's own words, then what is
 * happening now, the decisions they made, the helpers working on it, its plan,
 * and its history folded away. The status line says who has it, when, where
 * it lives and whether a chat follows it; the actions sit in the header menu.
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
  const infoParts: ReactNode[] = [
    ...statusWords(item, t),
    whenLabel(item, language, t),
    item.homeWorkspaceId ? (
      <WorkspaceName
        key="home"
        workspaceId={item.homeWorkspaceId}
        workspaces={workspaces}
        loaded={workspacesLoaded}
      />
    ) : (
      ""
    ),
    open && item.holderSessionId ? (
      <FollowingLink key="holder" sessionId={item.holderSessionId} />
    ) : (
      ""
    ),
  ];
  return (
    <article
      aria-label={t("items.detail.label")}
      className="grid min-w-0 content-start divide-y divide-line [&>*]:py-4 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0"
    >
      <header className="grid min-w-0 gap-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm text-ink-muted [&>span:first-child]:font-semibold [&>span:first-child]:text-ink">
            {joinParts(infoParts)}
          </p>
          <RowMenu
            disabled={pending}
            items={[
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
        <div className="flex flex-wrap gap-2">
          <StatusActions
            item={item}
            onArchive={() => void setArchived(true)}
            onRestore={() => void setArchived(false)}
            onStatus={(status) => void setStatus(status)}
            pending={pending}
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
        {quoteShown ? (
          <blockquote className="min-w-0 border-s-2 border-line ps-3">
            <ClampedText>{item.quote}</ClampedText>
          </blockquote>
        ) : null}
        {origin ? <p className="text-xs text-ink-muted">{origin}</p> : null}
        {actionError ? (
          <Alert title={t("items.detail.actionFailed")} tone="error">
            {actionError}
          </Alert>
        ) : null}
      </header>
      {needsYou}
      <ItemNow
        item={item}
        onAskContinue={() => void askToContinue()}
        pending={pending}
        waitingFor={
          hasItemWait || (waitsOnPerson && needsYou !== undefined)
            ? undefined
            : item.plan?.waitingFor
        }
      />
      {decided.length ? (
        <DetailSection title={t("items.detail.decisions")}>
          <ItemDecisions decided={decided} language={language} t={t} />
        </DetailSection>
      ) : null}
      {item.helpers.length ? (
        <DetailSection title={t("items.detail.sessions")}>
          <ContextList className="list-none gap-1">
            {item.helpers.map((helper) => (
              <div key={helper.sessionId}>
                <ContextLinkRow
                  href={chatHref(helper.sessionId, helper.workspaceId)}
                  rel="noopener"
                  target={
                    helper.personTracked && onOpenTrackedChat
                      ? undefined
                      : "_blank"
                  }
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
                      helper.personTracked
                        ? t("items.helper.trackedChat")
                        : undefined,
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
              </div>
            ))}
          </ContextList>
        </DetailSection>
      ) : null}
      {item.plan ? (
        <DetailSection title={t("items.plan.title")}>
          <ItemPlan
            className="ps-0 justify-items-start"
            detailsOpen
            assistantId={assistantId}
            item={item}
            items={items}
            onRefresh={onChanged}
            onSave={open ? savePlan : undefined}
            operations={operations}
          />
        </DetailSection>
      ) : null}
      {sorted.some((event) => event.kind !== "created") ? (
        <Disclosure>
          <DisclosureSummary>
            {t("items.detail.history", { count: sorted.length })}
          </DisclosureSummary>
          <ol className="grid gap-1.5 text-sm">
            {sorted.map((event) => (
              <TimelineRow
                event={event}
                key={event.id}
                language={language}
                t={t}
                workspaces={workspaces}
                workspacesLoaded={workspacesLoaded}
              />
            ))}
          </ol>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <TimeRow
              label={t("items.detail.created")}
              language={language}
              value={item.createdAt}
            />
            <TimeRow
              label={t("items.detail.updated")}
              language={language}
              value={item.updatedAt}
            />
            {item.closedAt ? (
              <TimeRow
                label={t("items.detail.closed")}
                language={language}
                value={item.closedAt}
              />
            ) : null}
            {item.archivedAt ? (
              <TimeRow
                label={t("items.detail.archived")}
                language={language}
                value={item.archivedAt}
              />
            ) : null}
          </dl>
        </Disclosure>
      ) : null}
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

/**
 * What is happening now: the assistant's summary (Markdown, folded when long),
 * the plan's progress, next step and waiting; or, for an assistant item nobody
 * has started, the one line and the button that asks it to start. Nothing
 * when neither applies.
 */
function ItemNow({
  item,
  onAskContinue,
  pending,
  waitingFor,
}: {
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
  if (!item.summary && !hasFields && !notStarted) return null;
  return (
    <DetailSection title={t("items.detail.now")}>
      {item.summary ? (
        <ClampedText
          as="div"
          className="whitespace-normal text-ink"
          clamp={6}
          tone="ink"
        >
          <MarkdownContent className="[--md-list-indent:--spacing(4)]" compact>
            {item.summary}
          </MarkdownContent>
        </ClampedText>
      ) : null}
      {hasFields ? (
        <dl className="grid min-w-0 gap-3">
          {progress ? (
            <DetailField label={t("items.detail.progress")}>
              <p className="text-sm text-ink">{progress}</p>
            </DetailField>
          ) : null}
          {nextAction ? (
            <DetailField label={t("items.detail.next")}>
              <ClampedText tone="ink">{nextAction}</ClampedText>
            </DetailField>
          ) : null}
          {waitingFor ? (
            <DetailField label={t("items.detail.waitingFor")}>
              <ClampedText tone="ink">{waitingFor}</ClampedText>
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
    </DetailSection>
  );
}

function StatusActions({
  item,
  onArchive,
  onRestore,
  onStatus,
  pending,
}: {
  item: PersonalAgentItem;
  onArchive: () => void;
  onRestore: () => void;
  onStatus: (status: PersonalAgentItemStatus) => void;
  pending: boolean;
}) {
  const { t } = useTranslation("personalAgent");
  if (item.archivedAt)
    return (
      <Button
        disabled={pending}
        onClick={onRestore}
        size="sm"
        variant="secondary"
      >
        {t("items.detail.restore")}
      </Button>
    );
  if (item.status === "open")
    return (
      <>
        <Button disabled={pending} onClick={() => onStatus("done")} size="sm">
          {t("items.detail.complete")}
        </Button>
        <Button
          disabled={pending}
          onClick={() => onStatus("dropped")}
          size="sm"
          variant="secondary"
        >
          {t("items.detail.drop")}
        </Button>
      </>
    );
  return (
    <>
      <Button
        disabled={pending}
        onClick={() => onStatus("open")}
        size="sm"
        variant="secondary"
      >
        {t("items.detail.reopen")}
      </Button>
      <Button
        disabled={pending}
        onClick={onArchive}
        size="sm"
        variant="secondary"
      >
        {t("items.detail.archive")}
      </Button>
    </>
  );
}

function DetailSection({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) {
  return (
    <section className="grid min-w-0 gap-3">
      <Subheading size="group">{title}</Subheading>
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
    <div className="grid min-w-0 gap-0.5">
      <dt className="text-xs font-semibold text-ink-muted">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/** A time as the short date and clock, relative to now; the full time on hover. */
function TimeRow({
  label,
  language,
  value,
}: {
  label: string;
  language: string;
  value: string;
}) {
  return (
    <>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="text-ink">
        <time dateTime={value} title={fullWhen(value)}>
          {shortWhen(value, language)}
        </time>
        <span className="ms-2 text-ink-faint">{relativeWhen(value)}</span>
      </dd>
    </>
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

function TimelineRow({
  event,
  language,
  t,
  workspaces,
  workspacesLoaded,
}: {
  event: PersonalAgentItemEvent;
  language: string;
  t: TFunction<"personalAgent">;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
}) {
  const detail = event.detail ?? {};
  const actor: Record<PersonalAgentItemEvent["actor"], string> = {
    person: t("items.actor.person"),
    assistant: t("items.actor.assistant"),
    foundry: t("items.actor.foundry"),
    session: t("items.actor.session"),
  };
  const owner = (value?: string) =>
    value === "person"
      ? t("items.card.you")
      : value === "assistant"
        ? t("items.owner.assistant")
        : (value ?? "");
  const title = detail.title || t("items.helper.unnamed");
  let line: string;
  switch (event.kind) {
    case "created":
      line = t("items.event.created");
      break;
    case "edited":
      line = t("items.event.edited");
      break;
    case "owner_changed":
      line = t("items.event.ownerChanged", {
        from: owner(detail.from),
        to: owner(detail.to),
      });
      break;
    case "status_changed":
      line = t("items.event.statusChanged", {
        from: itemStatusLabel(detail.from, t),
        to: itemStatusLabel(detail.to, t),
      });
      break;
    case "summary_updated":
      line = t("items.event.summaryUpdated");
      break;
    case "session_tracked":
      line = t("items.event.sessionTracked");
      break;
    case "session_untracked":
      line = t("items.event.sessionUntracked");
      break;
    case "helper_started":
      line = t("items.event.helperStarted", { title });
      break;
    case "helper_ended":
      line = t("items.event.helperEnded", {
        title,
        status: helperStatusLabel(detail.to ?? "done", t),
      });
      break;
    case "needs_you_opened":
      line = detail.title
        ? t("items.event.needsYouOpenedFor", { what: detail.title })
        : t("items.event.needsYouOpened");
      break;
    case "needs_you_answered":
      line = detail.quote
        ? t("items.event.needsYouAnsweredWith", { words: detail.quote })
        : t("items.event.needsYouAnswered");
      break;
    case "archived":
      line = t("items.event.archived");
      break;
    case "restored":
      line = t("items.event.restored");
      break;
    case "claimed":
      line = detail.from
        ? t("items.event.claimedReplaced")
        : t("items.event.claimed");
      break;
    case "released":
      line = t("items.event.released");
      break;
    case "decided":
      line = t("items.event.decided", { decision: detail.decision ?? "" });
      break;
    case "rehomed":
      line = t("items.event.rehomed", {
        from:
          workspaceLabel(detail.from, workspaces, t, workspacesLoaded) ||
          t("loading"),
        to:
          workspaceLabel(detail.to, workspaces, t, workspacesLoaded) ||
          t("loading"),
      });
      break;
  }
  return (
    <li className="flex min-w-0 items-baseline gap-2">
      <time
        className="flex-none text-xs text-ink-faint tabular-nums"
        dateTime={event.at}
        title={fullWhen(event.at)}
      >
        {shortWhen(event.at, language)}
      </time>
      <span className="flex-none text-xs text-ink-muted">
        {actor[event.actor]}
      </span>
      <ClampedText className="min-w-0 flex-1" clamp={2} tone="ink">
        {line}
      </ClampedText>
    </li>
  );
}
