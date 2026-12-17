import { Star, StarOff } from "lucide-react";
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
import {
  ContextMenu,
  ContextMenuPortal,
  ContextMenuTrigger,
} from "../../components/ui/context-menu";
import { openContextMenuFromKeyboard } from "../../components/ui/context-menu-keyboard";
import { EmptyState } from "../../components/ui/empty-state";
import {
  ContextMenuEntry,
  ContextMenuSurface,
} from "../../components/ui/row-menu-parts";
import { Subheading } from "../../components/ui/subheading";
import { CompactTime } from "../../components/ui/compact-time";
import { hasUnreadReply } from "../../lib/item-replies";
import { activityHelper, itemActivity, splitByActivity } from "./item-activity";
import {
  deliverableCount,
  groupByDay,
  groupByWorkspace,
  splitByStar,
  type ItemDayGroup,
  type ItemsGroupBy,
} from "./items-model";
import {
  activityTextClass,
  ItemLead,
  originLabel,
  StarMark,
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
  /** Stars or unstars an item from its row's menu; no menu without it. */
  onStar?: (item: PersonalAgentItem, starred: boolean) => void;
}

/** A section of the list: its key, heading and pinned kind, if pinned. */
interface ItemListGroup {
  key: string;
  heading: string;
  items: PersonalAgentItem[];
  pinned?: "needs-you" | "starred";
}

/**
 * The list: what needs the person (its turn, or something went wrong) pinned
 * first under 「需要你」, then (with `pinStarred`) the starred items under
 * 「星标」, then the rest by day of last update, newest day first, or by home
 * workspace, the most recently updated first; flat rows.
 */
export function ItemsList({
  items,
  narrowed = false,
  groupBy = "date",
  pinStarred = false,
  emptyStarred = false,
  ...rowProps
}: ItemsListProps & {
  groupBy?: ItemsGroupBy;
  /** The starred items get their own group under 「需要你」. */
  pinStarred?: boolean;
  /** The list shows only starred items: an empty one says how to star. */
  emptyStarred?: boolean;
}) {
  const { t, i18n } = useTranslation("personalAgent");
  const { needsYou, rest: notNeedingYou } = splitByActivity(items);
  const { starred, rest } = pinStarred
    ? splitByStar(notNeedingYou)
    : { starred: [], rest: notNeedingYou };
  const groups: ItemListGroup[] = [
    ...(needsYou.length
      ? [
          {
            key: "needs-you",
            heading: t("items.activity.needsYou"),
            items: needsYou,
            pinned: "needs-you" as const,
          },
        ]
      : []),
    ...(starred.length
      ? [
          {
            key: "starred",
            heading: t("items.star.starred"),
            items: starred,
            pinned: "starred" as const,
          },
        ]
      : []),
    ...(groupBy === "workspace"
      ? groupByWorkspace(rest).map((group) => ({
          key: `workspace:${group.workspaceId}`,
          heading:
            workspaceLabel(
              group.workspaceId,
              rowProps.workspaces,
              t,
              rowProps.workspacesLoaded,
            ) || t("loading"),
          items: group.items,
        }))
      : groupByDay(rest).map((group) => ({
          key: group.key,
          heading: dayLabel(group, t, i18n.language),
          items: group.items,
        }))),
  ];
  if (groups.length === 0)
    return emptyStarred ? (
      <EmptyState
        body={t("items.star.noneBody")}
        role="status"
        size="pane"
        title={t("items.star.noneTitle")}
      />
    ) : (
      <EmptyState
        body={t(narrowed ? "items.list.noMatchesBody" : "items.list.emptyBody")}
        role="status"
        size="pane"
        title={t("items.list.empty")}
      />
    );
  return (
    <div className="grid gap-4" data-items-list="">
      {groups.map((group) => (
        <ItemListSection
          {...rowProps}
          heading={group.heading}
          items={group.items}
          key={group.key}
          label={group.heading}
          pinned={group.pinned}
        />
      ))}
    </div>
  );
}

export function ItemListSection({
  busyId,
  heading,
  items,
  label,
  onOpen,
  onStar,
  onTick,
  pinned,
  selectedItemId,
  workspaces,
  workspacesLoaded = true,
}: Omit<ItemsListProps, "narrowed"> & {
  heading: string;
  label: string;
  /** A group pinned above the rest: 「需要你」, or the starred items. */
  pinned?: "needs-you" | "starred";
}) {
  return (
    <section
      aria-label={label}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5"
      data-pinned={pinned}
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
              onStar={onStar}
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
  onStar,
  onTick,
  selected,
  workspaces,
  workspacesLoaded,
}: {
  busy: boolean;
  item: PersonalAgentItem;
  onOpen: (itemId: string) => void;
  onStar?: (item: PersonalAgentItem, starred: boolean) => void;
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
  const row = (
    <div className="flex min-w-0 items-center gap-1">
      <ItemLead busy={busy} item={item} onTick={onTick} />
      <ContextRow
        className="min-w-0 flex-1"
        onClick={() => onOpen(item.id)}
        onKeyDown={onStar ? openContextMenuFromKeyboard : undefined}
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
        {item.starred ? <StarMark /> : null}
        <CompactTime
          at={item.updatedAt}
          className="flex-none text-2xs leading-tight text-ink-faint"
        />
      </ContextRow>
    </div>
  );
  if (!onStar) return row;
  // Right click, a long press on touch, or the keyboard's menu key: the
  // row's actions (more join the star here).
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuPortal>
        <ContextMenuSurface aria-label={item.text}>
          <ContextMenuEntry
            icon={
              item.starred ? (
                <StarOff aria-hidden="true" size={15} />
              ) : (
                <Star aria-hidden="true" size={15} />
              )
            }
            onSelect={() => onStar(item, !item.starred)}
          >
            {item.starred ? t("items.star.unstar") : t("items.star.star")}
          </ContextMenuEntry>
        </ContextMenuSurface>
      </ContextMenuPortal>
    </ContextMenu>
  );
}
