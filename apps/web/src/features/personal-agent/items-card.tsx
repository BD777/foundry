import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChevronRight } from "lucide-react";
import type {
  PersonalAgentItem,
  PersonalAgentItemList,
  PersonalAgentTask,
} from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import {
  ContextEmpty,
  ContextHeading,
  ContextHeadingAction,
  ContextList,
  ContextRow,
  ContextRowCopy,
  ContextSection,
} from "../../components/ui/context-card";
import { FinishedFold } from "../../components/finished-fold";
import { navigateToChat } from "../../lib/in-app-navigation";
import { CompactTime } from "../../components/ui/compact-time";
import { useItemCompletion } from "./item-completion";
import { visibleTasks } from "./assistant-model";
import { hasUnreadReply } from "../../lib/item-replies";
import { activityHelper, itemActivity, sessionStatus } from "./item-activity";
import {
  activityLabel,
  ActivityMark,
  activityTextClass,
  ItemLead,
  sessionStatusLabel,
  UnreadReplyMark,
} from "./items-marks";
import {
  deliverableCount,
  itemConclusionHeadline,
  linkedSessionIds,
} from "./items-model";

/** The rows the card shows; the rest sit behind 「全部」. */
const shownRows = 6;

export interface ItemsCardProps {
  /** Every open item, for the count and for the helpers they own. */
  open?: PersonalAgentItemList;
  openError: string;
  /** Items closed since the start of today. */
  closed: PersonalAgentItem[];
  /** Closed items with an unacknowledged completion notice: stay visible above the fold. */
  unreadClosedIds?: ReadonlySet<string>;
  /** The assistant's helpers; those of an item are shown on the item's row. */
  tasks: PersonalAgentTask[];
  projectName: (workspaceId: string) => string | undefined;
  onTick: (
    item: PersonalAgentItem,
    done: boolean,
    reason?: string,
  ) => Promise<void>;
  onOpenAll: () => void;
  onOpenItem: (itemId: string) => void;
}

/**
 * 「事项」: what the person wants done or plans, and the assistant's work on
 * it, in one list. Each open item is one row whose secondary line says who
 * has it and what is going on; items closed today and helpers without an
 * item fold away. The whole list is on the items page.
 */
export function ItemsCard({
  open,
  openError,
  closed,
  unreadClosedIds,
  tasks,
  projectName,
  onTick,
  onOpenAll,
  onOpenItem,
}: ItemsCardProps) {
  const { t } = useTranslation("personalAgent");
  const [tickError, setTickError] = useState("");
  const openItems = open?.items ?? [];
  const openCount = open?.total ?? 0;
  const unreadClosed = closed.filter((item) => unreadClosedIds?.has(item.id));
  const foldedClosed = closed.filter((item) => !unreadClosedIds?.has(item.id));
  const linked = linkedSessionIds([...openItems, ...closed]);
  const others = visibleTasks(
    tasks.filter((task) => !linked.has(task.sessionId ?? "")),
  );

  const completion = useItemCompletion(
    (item, reason) => onTick(item, true, reason),
    setTickError,
  );

  const all = (
    <ContextHeadingAction
      label={t("items.card.allLabel", { count: openCount })}
      onClick={onOpenAll}
    >
      {t("items.card.all")}
    </ContextHeadingAction>
  );

  return (
    <ContextSection aria-label={t("items.card.label")}>
      {completion.dialog}
      <ContextHeading action={all} count={openCount}>
        {t("items.card.title")}
      </ContextHeading>
      {openError ? (
        <Alert
          className="mb-2.5"
          size="compact"
          title={t("items.card.loadFailed")}
          tone="error"
        >
          {openError}
        </Alert>
      ) : null}
      {tickError ? (
        <Alert
          className="mb-2.5"
          size="compact"
          title={t("items.card.tickFailed")}
          tone="error"
        >
          {tickError}
        </Alert>
      ) : null}
      {openCount === 0 && unreadClosed.length === 0 && !openError ? (
        <ContextEmpty>{t("items.card.empty")}</ContextEmpty>
      ) : null}
      {openItems.length ? (
        <ContextList className="gap-1">
          {openItems.slice(0, shownRows).map((item) => (
            <ItemRow
              busy={completion.busyId === item.id}
              item={item}
              key={item.id}
              onOpen={onOpenItem}
              onTick={completion.request}
            />
          ))}
        </ContextList>
      ) : null}
      {unreadClosed.length ? (
        <ContextList className="gap-1">
          {unreadClosed.map((item) => (
            <ClosedRow item={item} key={item.id} onOpen={onOpenItem} />
          ))}
        </ContextList>
      ) : null}
      {others.active.length ? (
        <ContextList className="gap-1">
          {others.active.map((task) => (
            <TaskRow
              key={task.id}
              projectName={projectName(task.workspaceId)}
              task={task}
            />
          ))}
        </ContextList>
      ) : null}
      {others.ended.length ? (
        <FinishedFold
          label={t("items.card.otherEnded", { count: others.ended.length })}
          memoryKey="assistant-items-other-ended"
        >
          <ContextList className="gap-1">
            {others.ended.map((task) => (
              <TaskRow
                key={task.id}
                projectName={projectName(task.workspaceId)}
                task={task}
              />
            ))}
          </ContextList>
        </FinishedFold>
      ) : null}
      {foldedClosed.length ? (
        <FinishedFold
          label={t("items.card.ended", { count: foldedClosed.length })}
          memoryKey="assistant-items-ended"
        >
          <ContextList className="gap-1">
            {foldedClosed.map((item) => (
              <ClosedRow item={item} key={item.id} onOpen={onOpenItem} />
            ))}
          </ContextList>
        </FinishedFold>
      ) : null}
    </ContextSection>
  );
}

/** The row's second line: what is going on (its activity), in words. */
function detailLine(
  item: PersonalAgentItem,
  t: TFunction<"personalAgent">,
  unread: boolean,
): ReactNode {
  const activity = itemActivity(item);
  // The unread mark already says what an unread answer is.
  const status =
    unread && activity.reason === "unread_answer"
      ? ""
      : t(activity.labelKey as never);
  const count = deliverableCount(item);
  const helper =
    activity.tier === "running" || activity.tier === "attention"
      ? activityHelper(item)
      : undefined;
  const origin = item.origin;
  const rest = [
    helper ? helper.title || helper.project || t("items.helper.unnamed") : "",
    count?.awaiting
      ? t("items.activity.awaitingAcceptance", { count: count.awaiting })
      : "",
    count ? t("items.deliverables.listCount", count) : "",
    origin?.kind === "channel" && origin.requester
      ? t("items.card.fromChannel", {
          source: origin.name || origin.source || "",
          requester: origin.requester,
        })
      : item.owner === "person"
        ? (item.when ?? "")
        : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {status ? (
        <span className={activityTextClass(activity.tone)}>{status}</span>
      ) : null}
      {status && rest ? " · " : null}
      {rest}
      {item.updatedAt && item.owner !== "person" ? (
        <>
          {" · "}
          <CompactTime at={item.updatedAt} />
        </>
      ) : null}
    </>
  );
}

function ItemRow({
  busy,
  item,
  onOpen,
  onTick,
}: {
  busy: boolean;
  item: PersonalAgentItem;
  onOpen: (itemId: string) => void;
  onTick: (item: PersonalAgentItem) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const unread = hasUnreadReply(item);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <ItemLead
        busy={busy}
        item={item}
        onTick={(ticked) => void onTick(ticked)}
      />
      <ContextRow
        className="min-w-0 flex-1"
        onClick={() => onOpen(item.id)}
        title={item.text}
      >
        <ContextRowCopy
          detail={
            unread ? (
              <span className="flex min-w-0 items-center gap-1">
                <UnreadReplyMark />
                <span className="truncate">
                  · {detailLine(item, t, unread)}
                </span>
              </span>
            ) : (
              detailLine(item, t, unread)
            )
          }
          title={item.text}
        />
        <ChevronRight
          aria-hidden="true"
          className="flex-none text-ink-faint"
          size={14}
        />
      </ContextRow>
    </div>
  );
}

function ClosedRow({
  item,
  onOpen,
}: {
  item: PersonalAgentItem;
  onOpen: (itemId: string) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const count = deliverableCount(item);
  const conclusion = itemConclusionHeadline(item);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <ItemLead item={item} />
      <ContextRow
        className="min-w-0 flex-1"
        onClick={() => onOpen(item.id)}
        title={item.text}
      >
        <ContextRowCopy
          detail={
            <>
              {activityLabel(item, t)}
              {count ? ` · ${t("items.deliverables.listCount", count)}` : ""}
              {item.closedAt ? (
                <>
                  {" · "}
                  <CompactTime at={item.closedAt} />
                </>
              ) : null}
              {conclusion ? (
                <span className="block truncate text-ink-faint">
                  {conclusion}
                </span>
              ) : null}
            </>
          }
          title={item.text}
        />
        <ChevronRight
          aria-hidden="true"
          className="flex-none text-ink-faint"
          size={14}
        />
      </ContextRow>
    </div>
  );
}

function TaskRow({
  projectName,
  task,
}: {
  projectName?: string;
  task: PersonalAgentTask;
}) {
  const { t } = useTranslation("personalAgent");
  const detail = [
    projectName ? t("items.card.taskWhere", { project: projectName }) : "",
    task.waitingFor
      ? t("items.card.waitingForComputer", { computer: task.waitingFor })
      : sessionStatusLabel(task.status, t),
  ]
    .filter(Boolean)
    .join(" · ");
  const status = sessionStatus(task.status);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="flex w-7 flex-none justify-center">
        <ActivityMark mark={status.mark} tone={status.tone} />
      </span>
      <ContextRow
        className="min-w-0 flex-1"
        disabled={!task.sessionId}
        onClick={() => {
          if (task.sessionId) navigateToChat(task.sessionId, task.workspaceId);
        }}
        title={task.title}
      >
        <ContextRowCopy detail={detail} title={task.title} />
        {task.sessionId ? (
          <ChevronRight
            aria-hidden="true"
            className="flex-none text-ink-faint"
            size={14}
          />
        ) : null}
      </ContextRow>
    </div>
  );
}
