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
import {
  AssistantMark,
  ClosedMark,
  helperStatusLabel,
  ItemLead,
  stateLabel,
  UnreadReplyMark,
} from "./items-marks";
import {
  deliverableCount,
  hasUnreadReply,
  itemConclusionHeadline,
  itemMark,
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

/** The row's second line: who has the item and what is going on, in words. */
function detailLine(
  item: PersonalAgentItem,
  t: TFunction<"personalAgent">,
): ReactNode {
  const mark = itemMark(item);
  const status = stateLabel(item, t);
  const count = deliverableCount(item);
  const progress = count ? t("items.deliverables.listCount", count) : "";
  const origin = item.origin;
  if (origin?.kind === "channel" && origin.requester)
    return [
      status,
      progress,
      t("items.card.fromChannel", {
        source: origin.name || origin.source || "",
        requester: origin.requester,
      }),
    ]
      .filter(Boolean)
      .join(" · ");
  if (mark.kind === "person")
    return [status, progress, item.when].filter(Boolean).join(" · ");
  const helper =
    mark.kind === "assistant" && mark.state !== "idle"
      ? mark.helper
      : undefined;
  return (
    <>
      {[
        status,
        progress,
        helper
          ? helper.title || helper.project || t("items.helper.unnamed")
          : "",
      ]
        .filter(Boolean)
        .join(" · ")}
      {item.updatedAt ? (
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
            hasUnreadReply(item) ? (
              <span className="flex min-w-0 items-center gap-1">
                <UnreadReplyMark />
                <span className="truncate">· {detailLine(item, t)}</span>
              </span>
            ) : (
              detailLine(item, t)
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
              {stateLabel(item, t)}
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
      : helperStatusLabel(task.status, t),
  ]
    .filter(Boolean)
    .join(" · ");
  const ended =
    task.status === "done" ||
    task.status === "failed" ||
    task.status === "cancelled";
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="flex w-7 flex-none justify-center">
        {ended ? (
          <ClosedMark done={task.status === "done"} />
        ) : (
          <AssistantMark
            state={
              task.status === "asking" ||
              task.status === "running" ||
              task.status === "queued"
                ? task.status
                : "idle"
            }
          />
        )}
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
