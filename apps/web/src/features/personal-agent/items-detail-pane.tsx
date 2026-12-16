import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { reviewPersonalAgentDeliverable } from "../../api";
import { ChevronLeft, X } from "lucide-react";
import type {
  PersonalAgentItem,
  PersonalAgentItemDetail,
  PersonalAgentItemEvent,
  PersonalAgentItemPlan,
  PersonalAgentItemPlanChoice,
  PersonalAgentOperationSummary,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { MarkdownContent } from "../../components/conversation/markdown-content";
import { Button } from "../../components/ui/button";
import { SegmentedControl } from "../../components/ui/segmented-control";
import { findFoundryIds } from "../../lib/foundry-ids";
import { fullWhen } from "../../lib/time-format";
import { ItemDeliverables } from "./items-deliverables";
import { useDeliverableChanges } from "./item-deliverable-changes";
import { DeliverableChangesBar } from "./item-deliverable-changes-bar";
import {
  ItemReference,
  type OpenTrackedChat,
} from "./item-deliverable-presentation";
import { ItemHistory } from "./items-history";
import { ItemModelHistory } from "./item-model-history";
import { WorkspaceName } from "./items-home";
import { holderSince, ItemSessions, itemSessions } from "./item-sessions";
import { originLabel } from "./items-marks";
import { activityOperation } from "./item-activity";
import { shortWhen } from "./items-model";
import { ItemPlan } from "./person-list-plan";
import {
  fileTargetName,
  WorkspaceFilePreview,
  type WorkspaceFileTarget,
} from "../../components/workspace/workspace-file-preview";
import { personalItemActions } from "./use-personal-items";

const tabs = ["deliverables", "context", "execution", "history"] as const;
export type ItemDetailTab = (typeof tabs)[number] | "sessions" | "file";

export function itemDetailLabel(
  tab: ItemDetailTab,
  t: TFunction<"personalAgent">,
) {
  return {
    deliverables: t("items.detail.deliverables"),
    context: t("items.detail.context"),
    execution: t("items.detail.execution"),
    history: t("items.detail.activity"),
    sessions: t("items.detail.sessions"),
    file: t("items.detail.file"),
  }[tab];
}

export function ItemDetailPane({
  assistantId,
  detail,
  tab,
  onTab,
  onClose,
  onDismiss,
  insideDialog,
  onOpenTrackedChat,
  items,
  operations,
  workspaces,
  workspacesLoaded,
  onChanged,
  file,
}: {
  assistantId?: string;
  detail: PersonalAgentItemDetail;
  /** The document the file tab shows. */
  file?: WorkspaceFileTarget;
  tab: ItemDetailTab;
  onTab: (tab: ItemDetailTab) => void;
  onClose: () => void;
  /** Closes the reading pane for good; Back (onClose) returns to the tab a file was opened from. */
  onDismiss?: () => void;
  insideDialog: boolean;
  onOpenTrackedChat?: OpenTrackedChat;
  items: PersonalAgentItem[];
  operations: PersonalAgentOperationSummary[];
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
  onChanged: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation("personalAgent");
  const fileShown = tab === "file" ? file : undefined;
  const heading = fileShown
    ? fileTargetName(fileShown)
    : itemDetailLabel(tab, t);
  const back = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    back.current?.focus();
  }, []);
  useLayoutEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [tab]);
  const { item, events } = detail;
  const subheading = fileShown ? fileShown.path : item.text;
  const sorted = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const decisions = sorted.filter(
    (event) => event.kind === "decided" && event.detail?.decision,
  );
  const editable = item.status === "open" && !item.archivedAt;
  const save = async (
    target: PersonalAgentItem,
    choice: PersonalAgentItemPlanChoice,
  ) => {
    await personalItemActions.setPlan(assistantId, target, choice);
    await onChanged();
  };
  // The person's deliverable changes in this sitting go to the item
  // conversation as one message; leaving the tab sends what is waiting.
  const [editingDeliverable, setEditingDeliverable] = useState(false);
  const changes = useDeliverableChanges(assistantId, item, editingDeliverable);
  const { send: sendChanges } = changes;
  useEffect(() => {
    if (tab !== "deliverables") void sendChanges();
  }, [tab, sendChanges]);
  /**
   * The deliverables tab shows the saved item at once; the list and the
   * detail catch up without holding the person's next action.
   */
  const refreshInBackground = () =>
    void onChanged().catch((reason: unknown) =>
      console.warn("item refresh after a deliverable change", reason),
    );
  const savePlan = (target: PersonalAgentItem, plan: PersonalAgentItemPlan) =>
    save(
      target,
      choiceOf({ route: plan.route, dependencies: plan.dependencies }),
    );

  return (
    <section
      aria-label={heading}
      className="flex h-full min-h-0 min-w-0 flex-col bg-panel"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !insideDialog && !event.defaultPrevented)
          onClose();
      }}
    >
      {!insideDialog ? (
        <header className="flex min-w-0 flex-none items-center gap-2 border-b border-line px-3 py-2">
          <Button
            aria-label={t("items.detail.backToSidebar")}
            onClick={onClose}
            ref={back}
            size="icon"
            variant="ghost"
          >
            <ChevronLeft aria-hidden="true" size={18} />
          </Button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-ink">
              {heading}
            </h2>
            <p className="truncate text-xs text-ink-muted" title={subheading}>
              {subheading}
            </p>
          </div>
          <Button
            aria-label={t("items.detail.closePane")}
            onClick={onDismiss ?? onClose}
            size="icon"
            variant="ghost"
          >
            <X aria-hidden="true" size={18} />
          </Button>
        </header>
      ) : null}
      {tab !== "sessions" && tab !== "file" ? (
        <div className="min-w-0 flex-none border-b border-line px-3 py-2">
          <SegmentedControl
            aria-label={t("items.detail.materials")}
            onValueChange={onTab}
            options={tabs.map((value) => ({
              label: itemDetailLabel(value, t),
              value,
            }))}
            size="sm"
            value={tab}
            wrap
          />
        </div>
      ) : null}
      {tab === "deliverables" ? (
        <DeliverableChangesBar
          status={changes.status}
          onSend={() => void changes.send()}
        />
      ) : null}
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" ref={scroll}>
        <div className="mx-auto grid w-full max-w-[640px] min-w-0 content-start gap-5 px-4 py-5 sm:px-6">
          {tab === "deliverables" ? (
            <ItemDeliverables
              key={item.id}
              item={item}
              onChange={changes.record}
              onEditing={setEditingDeliverable}
              onSave={async (target, fields) => {
                const saved = await personalItemActions.setPlan(
                  assistantId,
                  target,
                  choiceOf(fields),
                );
                refreshInBackground();
                return saved;
              }}
              onOpenTrackedChat={onOpenTrackedChat}
              onReview={async (target, action, input) => {
                const saved = await reviewPersonalAgentDeliverable(
                  assistantId,
                  target.id,
                  action,
                  { ...input, revision: target.revision },
                );
                refreshInBackground();
                return saved;
              }}
            />
          ) : null}
          {tab === "context" ? (
            <ItemBackground
              item={item}
              events={sorted}
              workspaces={workspaces}
              workspacesLoaded={workspacesLoaded}
              onOpenTrackedChat={onOpenTrackedChat}
            />
          ) : null}
          {tab === "execution" ? (
            <>
              {item.touches?.length ? (
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-ink-muted">
                  <span>{t("items.home.touches")}</span>
                  {item.touches.map((workspaceId) => (
                    <WorkspaceName
                      key={workspaceId}
                      workspaceId={workspaceId}
                      workspaces={workspaces}
                      loaded={workspacesLoaded}
                    />
                  ))}
                </div>
              ) : null}
              <ItemPlan
                assistantId={assistantId}
                className="gap-3 ps-0"
                detailsOpen
                itemChoice
                insideDialog={insideDialog}
                item={item}
                items={items}
                operations={operations}
                onRefresh={onChanged}
                onSave={editable ? savePlan : undefined}
              />
              {decisions.length ? (
                <section className="grid min-w-0 gap-3">
                  <h3 className="text-sm font-semibold text-ink">
                    {t("items.detail.decisions")}
                  </h3>
                  <ItemDecisions
                    decided={decisions}
                    language={i18n.language}
                    t={t}
                  />
                </section>
              ) : null}
              <ItemModelHistory
                key={item.id}
                assistantId={assistantId}
                itemId={item.id}
                helpers={item.helpers}
              />
              {!item.plan && !decisions.length && !editable ? (
                <p className="text-sm text-ink-muted">
                  {t("items.detail.noPlan")}
                </p>
              ) : null}
            </>
          ) : null}
          {tab === "history" ? (
            <ItemHistory
              item={item}
              sorted={sorted}
              language={i18n.language}
              t={t}
              workspaces={workspaces}
              workspacesLoaded={workspacesLoaded}
            />
          ) : null}
          {tab === "file" ? (
            fileShown ? (
              <WorkspaceFilePreview
                key={`${fileShown.workspaceId}:${fileShown.path}`}
                target={fileShown}
              />
            ) : (
              <p className="text-sm text-ink-muted">
                {t("items.detail.fileMissing")}
              </p>
            )
          ) : null}
          {tab === "sessions" ? (
            <ItemSessions
              helpers={itemSessions(item)}
              holder={item.holder}
              holderSince={holderSince(item)}
              holderSessionId={
                item.status === "open" ? item.holderSessionId : undefined
              }
              onOpenTrackedChat={onOpenTrackedChat}
              dispatch={activityOperation(item, operations)}
              assistantId={assistantId}
              onChanged={onChanged}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** The home has its own control, so a plan save never moves the item. */
function choiceOf(
  plan: Pick<
    PersonalAgentItemPlan,
    "route" | "dependencies" | "outcome" | "deliverables"
  >,
): PersonalAgentItemPlanChoice {
  return {
    route: plan.route?.kind,
    dependencies: plan.dependencies,
    outcome: plan.outcome,
    deliverables: plan.deliverables,
  };
}

function ItemBackground({
  item,
  events,
  workspaces,
  workspacesLoaded,
  onOpenTrackedChat,
}: {
  item: PersonalAgentItem;
  events: PersonalAgentItemEvent[];
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t, i18n } = useTranslation("personalAgent");
  const updates = events
    .filter((event) => event.kind === "summary_updated")
    .reverse();
  const updatedAt = updates[0]?.at ?? item.updatedAt;
  const sources = [
    ...new Set([
      ...updates.flatMap(({ detail }) =>
        detail?.sessionId ? [detail.sessionId] : [],
      ),
      ...findFoundryIds(item.summary ?? "")
        .filter(({ kind }) => kind === "session")
        .map(({ id }) => id),
    ]),
  ].slice(0, 3);
  const source = originLabel(item, t);
  const quote = item.quote?.trim();
  return (
    <>
      {quote || source ? (
        <figure className="min-w-0 border-s-2 border-line-strong ps-4">
          <figcaption className="flex flex-wrap items-baseline gap-x-2 gap-y-1 pb-1 text-xs text-ink-muted">
            <span className="font-semibold">
              {t("items.detail.originalRequest")}
            </span>
            {item.origin?.kind !== "channel" ? (
              <span>{t("items.card.you")}</span>
            ) : null}
            {source ? <span>{source}</span> : null}
            <time dateTime={item.createdAt} title={fullWhen(item.createdAt)}>
              {shortWhen(item.createdAt, i18n.language)}
            </time>
            {item.homeWorkspaceId ? (
              <WorkspaceName
                workspaceId={item.homeWorkspaceId}
                workspaces={workspaces}
                loaded={workspacesLoaded}
              />
            ) : null}
          </figcaption>
          {quote ? (
            <blockquote className="text-md leading-[1.75] whitespace-pre-wrap text-ink-2 wrap-anywhere">
              {quote}
            </blockquote>
          ) : null}
        </figure>
      ) : null}
      <section className="grid min-w-0 gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-ink-muted">
          <h3 className="text-base font-semibold text-ink">
            {t("items.detail.notes")}
          </h3>
          {item.summary ? (
            <time dateTime={updatedAt} title={fullWhen(updatedAt)}>
              {t("items.detail.updatedAt", {
                at: shortWhen(updatedAt, i18n.language),
              })}
            </time>
          ) : null}
          {item.summary
            ? sources.map((id) => (
                <ItemReference
                  chip
                  key={id}
                  value={{
                    kind: "session",
                    ref: id,
                    label: item.helpers.find(
                      (helper) => helper.sessionId === id,
                    )?.title,
                  }}
                  item={item}
                  onOpenTrackedChat={onOpenTrackedChat}
                />
              ))
            : null}
        </div>
        {item.summary ? (
          <MarkdownContent variant="reading">{item.summary}</MarkdownContent>
        ) : (
          <p className="text-sm text-ink-muted">{t("items.detail.noNotes")}</p>
        )}
      </section>
    </>
  );
}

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
    <ol className="grid min-w-0 gap-3 text-sm leading-relaxed wrap-anywhere">
      {decided.map((event) => {
        const replaced = superseded.has(event.id);
        return (
          <li className="grid gap-1" key={event.id}>
            <time
              className="text-xs text-ink-muted"
              dateTime={event.at}
              title={fullWhen(event.at)}
            >
              {shortWhen(event.at, language)}
            </time>
            <p
              className={replaced ? "text-ink-muted line-through" : "text-ink"}
            >
              {event.detail?.decision}
            </p>
            {replaced ? (
              <p className="text-xs text-ink-muted">
                {t("items.detail.decisionSuperseded")}
              </p>
            ) : null}
            {event.detail?.quote ? (
              <p className="text-xs text-ink-muted">
                {t("items.detail.decisionQuote", { quote: event.detail.quote })}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
