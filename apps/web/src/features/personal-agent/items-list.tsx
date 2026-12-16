import { useTranslation } from "react-i18next";
import type {
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import {
  ContextList,
  ContextRow,
  ContextRowCopy,
} from "../../components/ui/context-card";
import { EmptyState } from "../../components/ui/empty-state";
import { Subheading } from "../../components/ui/subheading";
import { CompactTime } from "../../components/ui/compact-time";
import { hasUnreadReply } from "../../lib/item-replies";
import { activityHelper, itemActivity, splitByActivity } from "./item-activity";
import { deliverableCount, groupByDay, type ItemDayGroup } from "./items-model";
import {
  activityTextClass,
  ItemLead,
  originLabel,
  UnreadReplyMark,
  whenLabel,
  workspaceLabel,
} from "./items-marks";

export interface ItemsListProps {
  items: PersonalAgentItem[];
  /** For the name of the workspace an item lives in. */
  workspaces: WorkspaceProjection[];
  /** Whether `workspaces` is read; until then an unknown one goes unnamed. */
  workspacesLoaded?: boolean;
  selectedItemId?: string;
  /** A tab, filter or search narrows the list: an empty one says so. */
  narrowed?: boolean;
  /** The item whose tick is being saved. */
  busyId: string;
  onOpen: (itemId: string) => void;
  onTick: (item: PersonalAgentItem) => void;
}

/**
 * The list: what needs the person (its turn, or something went wrong) pinned
 * first under 「需要你」, then one group per day of last update, newest day
 * first, flat rows.
 */
export function ItemsList({
  items,
  workspaces,
  workspacesLoaded = true,
  selectedItemId,
  narrowed = false,
  busyId,
  onOpen,
  onTick,
}: ItemsListProps) {
  const { t, i18n } = useTranslation("personalAgent");
  const { needsYou, rest } = splitByActivity(items);
  const groups = groupByDay(rest);
  if (groups.length === 0 && needsYou.length === 0)
    return (
      <EmptyState
        body={t(narrowed ? "items.list.noMatchesBody" : "items.list.emptyBody")}
        role="status"
        size="pane"
        title={t("items.list.empty")}
      />
    );
  return (
    <div className="grid gap-4">
      {needsYou.length ? (
        <ItemListSection
          busyId={busyId}
          heading={t("items.activity.needsYou")}
          items={needsYou}
          label={t("items.activity.needsYou")}
          onOpen={onOpen}
          onTick={onTick}
          pinned
          selectedItemId={selectedItemId}
          workspaces={workspaces}
          workspacesLoaded={workspacesLoaded}
        />
      ) : null}
      {groups.map((group) => {
        const label = dayLabel(group, t, i18n.language);
        return (
          <ItemListSection
            busyId={busyId}
            heading={label}
            items={group.items}
            key={group.key}
            label={label}
            onOpen={onOpen}
            onTick={onTick}
            selectedItemId={selectedItemId}
            workspaces={workspaces}
            workspacesLoaded={workspacesLoaded}
          />
        );
      })}
    </div>
  );
}

export function ItemListSection({
  busyId,
  heading,
  items,
  label,
  onOpen,
  onTick,
  pinned = false,
  selectedItemId,
  workspaces,
  workspacesLoaded = true,
}: Omit<ItemsListProps, "narrowed"> & {
  heading: string;
  label: string;
  /** The 「需要你」 group, above the days. */
  pinned?: boolean;
}) {
  return (
    <section
      aria-label={label}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5"
      data-pinned={pinned ? "needs-you" : undefined}
    >
      <Subheading size="caption">{heading}</Subheading>
      {items.length > 0 ? (
        <ContextList className="gap-1">
          {items.map((item) => (
            <ItemListRow
              busy={busyId === item.id}
              item={item}
              key={item.id}
              onOpen={onOpen}
              onTick={onTick}
              selected={item.id === selectedItemId}
              workspaces={workspaces}
              workspacesLoaded={workspacesLoaded}
            />
          ))}
        </ContextList>
      ) : null}
    </section>
  );
}

function dayLabel(
  group: ItemDayGroup,
  t: (key: "items.list.today" | "items.list.yesterday") => string,
  language: string,
): string {
  if (group.relation === "today") return t("items.list.today");
  if (group.relation === "yesterday") return t("items.list.yesterday");
  return new Intl.DateTimeFormat(language, {
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).format(group.day);
}

function ItemListRow({
  busy,
  item,
  onOpen,
  onTick,
  selected,
  workspaces,
  workspacesLoaded,
}: {
  busy: boolean;
  item: PersonalAgentItem;
  onOpen: (itemId: string) => void;
  onTick: (item: PersonalAgentItem) => void;
  selected: boolean;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
}) {
  const { t, i18n } = useTranslation("personalAgent");
  // Only a channel names someone else; the person's own web and self-chat items need no origin.
  const origin = item.origin?.kind === "channel" ? originLabel(item, t) : "";
  const activity = itemActivity(item);
  const unread = hasUnreadReply(item);
  const count = deliverableCount(item);
  const helper = activityHelper(item);
  // The unread mark already says what an unread answer is.
  const state =
    unread && activity.reason === "unread_answer"
      ? ""
      : t(activity.labelKey as never);
  const meta = [
    activity.tier === "running" || activity.tier === "attention"
      ? helper?.title || helper?.project || ""
      : "",
    count?.awaiting
      ? t("items.activity.awaitingAcceptance", { count: count.awaiting })
      : "",
    count ? t("items.deliverables.listCount", count) : "",
    whenLabel(item, i18n.language, t),
    // The inbox is where an item lives by default; only a workspace is named.
    item.homeWorkspaceId
      ? workspaceLabel(item.homeWorkspaceId, workspaces, t, workspacesLoaded)
      : "",
    origin,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex min-w-0 items-center gap-1">
      <ItemLead busy={busy} item={item} onTick={onTick} />
      <ContextRow
        className="min-w-0 flex-1"
        onClick={() => onOpen(item.id)}
        selected={selected}
        title={item.text}
      >
        <ContextRowCopy
          detail={
            <span
              className="flex min-w-0 items-center gap-1"
              data-activity={activity.reason ?? activity.tier}
            >
              {unread ? <UnreadReplyMark /> : null}
              {state || meta ? (
                <span className="min-w-0 truncate">
                  {unread ? "· " : null}
                  {state ? (
                    <span className={activityTextClass(activity.tone)}>
                      {state}
                    </span>
                  ) : null}
                  {state && meta ? " · " : null}
                  {meta}
                </span>
              ) : null}
            </span>
          }
          title={item.text}
        />
        <CompactTime
          at={item.updatedAt}
          className="flex-none text-2xs leading-tight text-ink-faint"
        />
      </ContextRow>
    </div>
  );
}
