import { useItemCompletion } from "./item-completion";
import { SlidersHorizontal } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  DeviceProjection,
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { TextInput } from "../../components/ui/field";
import { EmptyState } from "../../components/ui/empty-state";
import { SelectMenu } from "../../components/ui/select-menu";
import { Skeleton } from "../../components/ui/loading";
import {
  SegmentedControl,
  type SegmentOption,
} from "../../components/ui/segmented-control";
import { cn } from "../../lib/cn";
import { serverErrorText } from "../../lib/errors";
import { itemsWorkspaceParam } from "../../lib/in-app-navigation";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import { dateOnly } from "../../lib/time-format";
import { assistantOverview, useLiveEach } from "../../live";
import {
  customRange,
  inboxFilter,
  itemsFilterQuery,
  rangeFor,
  rangePresets,
  type RangePreset,
} from "./items-model";
import { ItemConversation, ItemPaneHeader } from "./item-conversation";
import { ItemDetail } from "./items-detail";
import { ItemDetailPane } from "./items-detail-pane";
import { homeOptions } from "./items-home";
import { ItemsList } from "./items-list";
import { workspaceLabel } from "./items-marks";
import { ItemsReview } from "./items-review";
import { useItemsView, type ItemsView } from "./items-view";
import {
  personalItemActions,
  usePagedPersonalItems,
  usePersonalItemDetail,
  usePersonalItemOperations,
  usePersonalItemReport,
} from "./use-personal-items";

type ItemsTab = "open" | "finished" | "archived" | "review";
type RangeChoice = RangePreset | "custom";

export interface AssistantItemsPageProps {
  assistantId?: string;
  /** The item whose conversation is open; the URL names it. */
  selectedItemId?: string;
  renderNeedsYou?: (
    item: PersonalAgentItem,
    onChanged: () => Promise<void>,
    openSource: (sessionId: string, messageId: string) => boolean,
  ) => ReactNode;
  /** The reply to an item's item_attention entry, in its attention notice. */
  renderAttentionReply?: (
    item: PersonalAgentItem,
    onChanged: () => Promise<void>,
  ) => ReactNode;
  sidebarCollapsed?: boolean;
  devices?: DeviceProjection[];
  onOpenTrackedChat?: (
    itemId: string,
    sessionId: string,
    trigger: HTMLElement,
  ) => void;
  onSelectItem: (itemId: string | undefined) => void;
  /** Back to the assistant's conversation, e.g. after asking for a summary. */
  onOpenAssistant: () => void;
  /** For the names of the workspaces items live in, and the filter. */
  workspaces: WorkspaceProjection[];
  /**
   * Whether `workspaces` is read. Until then a workspace the URL or a row
   * names is not yet known, not one the person cannot see.
   */
  workspacesLoaded?: boolean;
}

/**
 * 「事项」: every item the person has, by tab (open, finished, archived), by
 * the time it last changed, searched, a page at a time; the selected item's conversation
 * beside it. Review groups the changes in the selected period.
 */
export function AssistantItemsPage({
  assistantId,
  devices = [],
  sidebarCollapsed = false,
  selectedItemId,
  renderNeedsYou,
  renderAttentionReply,
  onSelectItem,
  onOpenTrackedChat,
  onOpenAssistant,
  workspaces,
  workspacesLoaded = true,
}: AssistantItemsPageProps) {
  const { t } = useTranslation("personalAgent");
  const [tab, setTab] = useState<ItemsTab>("open");
  const [range, setRange] = useState<RangeChoice>("week");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [search, setSearch] = useState("");
  // A workspace id, the inbox or "" for every item. The URL is read once
  // when the page opens; the filter writes it back, never the other way.
  const [workspaceFilter, setWorkspaceFilter] = useState(() =>
    readPageQuery(itemsWorkspaceParam),
  );
  const chooseWorkspace = (value: string) => {
    setWorkspaceFilter(value);
    replacePageQuery({ [itemsWorkspaceParam]: value });
  };
  const query = useDebounced(search.trim(), 250);
  const reviewing = tab === "review";
  const [tickError, setTickError] = useState("");
  const [starError, setStarError] = useState("");
  // The view (group by, only starred) applies to the open items.
  const [view, setView] = useItemsView();
  const openTab = tab === "open";
  const onlyStarred = openTab && view.onlyStarred;

  const bounds =
    range === "custom" ? customRange(customFrom, customTo) : rangeFor(range);
  const list = usePagedPersonalItems(
    assistantId,
    tab === "review"
      ? undefined
      : {
          view: tab,
          ...itemsFilterQuery(workspaceFilter),
          q: query || undefined,
          // The starred items come first so the pinned group is whole
          // however many pages are shown.
          ...(onlyStarred
            ? { starred: true }
            : openTab
              ? { starredFirst: true }
              : {}),
        },
  );
  const detail = usePersonalItemDetail(assistantId, selectedItemId);
  const review = usePersonalItemReport(
    assistantId,
    reviewing
      ? {
          from: bounds.from ?? "1970-01-01T00:00:00.000Z",
          to: bounds.to ?? "2100-01-01T00:00:00.000Z",
        }
      : undefined,
  );

  const reloadList = reviewing ? review.reload : list.reload;
  const reloadAll = async () => {
    await Promise.all([reloadList(), detail.reload()]);
  };

  const star = async (item: PersonalAgentItem, starred: boolean) => {
    setStarError("");
    try {
      await personalItemActions.setStarred(assistantId, item, starred);
      await reloadAll();
    } catch (error) {
      setStarError(serverErrorText(error));
    }
  };

  const completion = useItemCompletion(async (item, reason) => {
    await personalItemActions.setStatus(assistantId, item, "done", reason);
    void reloadAll().catch((error: unknown) =>
      setTickError(serverErrorText(error)),
    );
  }, setTickError);

  const tabOptions: SegmentOption<ItemsTab>[] = [
    { value: "open", label: t("items.tabs.open") },
    { value: "finished", label: t("items.tabs.finished") },
    { value: "archived", label: t("items.tabs.archived") },
    { value: "review", label: t("items.tabs.review") },
  ];
  const rangeOptions: SegmentOption<RangeChoice>[] = [
    ...rangePresets.map((preset) => ({
      value: preset,
      label: t(`items.range.${preset}`),
    })),
    { value: "custom", label: t("items.range.custom") },
  ];
  const rangeLabel = describeRange(bounds, t);
  const rangePicker = (
    <>
      <SelectMenu
        ariaLabel={t("items.range.label")}
        onChange={(value) => setRange(value as RangeChoice)}
        options={rangeOptions}
        tone="boxed"
        value={range}
      />
      {range === "custom" ? (
        <div className="grid min-w-0 grid-cols-[repeat(2,minmax(0,1fr))] gap-2">
          <label className="grid min-w-0 gap-1 text-xs text-ink-muted">
            {t("items.range.from")}
            <TextInput
              className="w-full min-w-0"
              onChange={(event) => setCustomFrom(event.target.value)}
              tone="boxed"
              type="date"
              value={customFrom}
            />
          </label>
          <label className="grid min-w-0 gap-1 text-xs text-ink-muted">
            {t("items.range.to")}
            <TextInput
              className="w-full min-w-0"
              onChange={(event) => setCustomTo(event.target.value)}
              tone="boxed"
              type="date"
              value={customTo}
            />
          </label>
        </div>
      ) : null}
    </>
  );

  const choices = homeOptions(workspaces);
  const workspaceFilterOptions = [
    { value: "", label: t("items.filter.all") },
    { value: inboxFilter, label: t("items.home.inbox") },
    ...choices,
    // A link may name a workspace that is no longer a choice (archived),
    // or one not read yet.
    ...(workspaceFilter &&
    workspaceFilter !== inboxFilter &&
    !choices.some((choice) => choice.value === workspaceFilter)
      ? [
          {
            value: workspaceFilter,
            label:
              workspaceLabel(
                workspaceFilter,
                workspaces,
                t,
                workspacesLoaded,
              ) || t("loading"),
          },
        ]
      : []),
  ];

  const shown = list.items.length;
  const backToList = () => onSelectItem(undefined);
  const openTrackedChat =
    onOpenTrackedChat && selectedItemId
      ? (sessionId: string, trigger: HTMLElement) =>
          onOpenTrackedChat(selectedItemId, sessionId, trigger)
      : undefined;
  const reviewItems =
    review.value?.groups.flatMap((group) => group.items) ?? [];
  const listItems = list.items;
  const visibleItems = reviewing ? reviewItems : listItems;
  // The row the person picked shows the item at once (its words, state and
  // summary); its timeline and conversation load beside it.
  const row = selectedItemId
    ? visibleItems.find((item) => item.id === selectedItemId)
    : undefined;
  const rowAssistant = row?.assistantId ?? assistantId;
  // The item's runs, from its own assistant once known: only its plan
  // shows them.
  const itemAssistant =
    detail.value?.assistantId ?? row?.assistantId ?? assistantId;
  const operations = usePersonalItemOperations(
    itemAssistant,
    itemAssistant ? selectedItemId : undefined,
  );
  useWarmAssistants(listItems, assistantId);
  const selectedDetail =
    detail.value ??
    (row && rowAssistant
      ? { assistantId: rowAssistant, item: row, events: [] }
      : undefined);
  const markSeen = (itemId: string) => {
    list.markSeen(itemId);
    detail.markSeen();
  };
  const rowProps = {
    busyId: completion.busyId,
    onOpen: onSelectItem,
    onStar: (item: PersonalAgentItem, starred: boolean) =>
      void star(item, starred),
    onTick: completion.request,
    selectedItemId,
    workspaces,
    workspacesLoaded,
  };

  return (
    <div className="flex h-full min-h-0 min-w-0">
      {completion.dialog}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col sidebar:w-[312px] sidebar:flex-none",
          selectedItemId && "max-sidebar:hidden",
        )}
      >
        <header className="grid min-w-0 flex-none grid-cols-[minmax(0,1fr)] gap-2 border-b border-line px-3 py-2">
          <h1 className="text-base font-semibold text-ink max-sidebar:hidden">
            {t("items.title")}
          </h1>
          <SegmentedControl
            aria-label={t("items.tabs.label")}
            onValueChange={setTab}
            options={tabOptions}
            size="sm"
            value={tab}
            wrap
          />
          {reviewing ? (
            <>
              {rangePicker}
              <p className="text-xs text-ink-muted">
                {t("items.review.description")}
              </p>
            </>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <SelectMenu
                ariaLabel={t("items.filter.workspace")}
                className="max-w-32"
                onChange={chooseWorkspace}
                options={workspaceFilterOptions}
                tone="boxed"
                value={workspaceFilter}
              />
              <TextInput
                aria-label={t("items.search.label")}
                className="min-w-0 flex-1"
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("items.search.placeholder")}
                tone="boxed"
                type="search"
                value={search}
              />
              {openTab ? (
                <ItemsViewMenu onChange={setView} view={view} />
              ) : null}
            </div>
          )}
        </header>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-3 py-3">
          {!reviewing && list.error ? (
            <Alert
              className="mb-3"
              title={t("items.list.loadFailed")}
              tone="error"
            >
              {list.error}
            </Alert>
          ) : null}
          {starError ? (
            <Alert className="mb-3" title={t("items.star.failed")} tone="error">
              {starError}
            </Alert>
          ) : null}
          {tickError ? (
            <Alert
              className="mb-3"
              title={t("items.card.tickFailed")}
              tone="error"
            >
              {tickError}
            </Alert>
          ) : null}
          {reviewing ? (
            <ItemsReview
              {...rowProps}
              assistantId={assistantId}
              error={review.error}
              onAsked={onOpenAssistant}
              periodLabel={
                range === "custom" ? rangeLabel : t(`items.range.${range}`)
              }
              rangeLabel={rangeLabel}
              report={review.value}
            />
          ) : list.loading ? (
            <Skeleton label={t("loading")} rows={4} />
          ) : (
            <>
              <ItemsList
                {...rowProps}
                emptyStarred={onlyStarred && !workspaceFilter && !query}
                groupBy={openTab ? view.groupBy : "date"}
                items={listItems}
                narrowed={
                  tab !== "open" ||
                  Boolean(workspaceFilter) ||
                  Boolean(query) ||
                  onlyStarred
                }
                pinStarred={openTab && !onlyStarred}
              />
              <div className="mt-4 flex flex-wrap items-center gap-3">
                {list.hasMore ? (
                  <Button
                    onClick={() => void list.loadMore()}
                    size="sm"
                    variant="secondary"
                  >
                    {t("items.list.loadMore")}
                  </Button>
                ) : null}
                {shown > 0 ? (
                  <p className="text-xs text-ink-faint">
                    {t("items.list.shown", { shown, total: list.total })}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col sidebar:border-s sidebar:border-line",
          !selectedItemId && "max-sidebar:hidden",
        )}
      >
        {selectedItemId ? (
          selectedDetail ? (
            <ItemConversation
              assistantId={selectedDetail.assistantId}
              devices={devices}
              events={selectedDetail.events}
              homeMessage={selectedDetail.homeMessage}
              item={selectedDetail.item}
              key={selectedItemId}
              onAnswerSeen={markSeen}
              onBack={backToList}
              onOpenTrackedChat={openTrackedChat}
              renderPanel={(
                tab,
                onTab,
                onClose,
                insideDialog,
                file,
                onDismiss,
              ) => (
                <ItemDetailPane
                  assistantId={selectedDetail.assistantId}
                  detail={selectedDetail}
                  file={file}
                  insideDialog={insideDialog}
                  items={visibleItems.filter(
                    (entry) => entry.status === "open",
                  )}
                  onChanged={reloadAll}
                  onClose={onClose}
                  onDismiss={onDismiss}
                  onOpenTrackedChat={openTrackedChat}
                  onTab={onTab}
                  operations={operations.value ?? []}
                  tab={tab}
                  workspaces={workspaces}
                  workspacesLoaded={workspacesLoaded}
                />
              )}
              sidebarCollapsed={sidebarCollapsed}
              workspaces={workspaces}
            >
              {(openSource, onOpenPanel) => (
                <ItemDetail
                  assistantId={selectedDetail.assistantId}
                  detail={selectedDetail}
                  onOpenPanel={onOpenPanel}
                  onChanged={reloadAll}
                  onOpenTrackedChat={openTrackedChat}
                  onOpenAssistant={onOpenAssistant}
                  onDeleted={() => {
                    backToList();
                    void reloadList();
                  }}
                  needsYou={
                    selectedDetail.item.needsYou?.length
                      ? renderNeedsYou?.(
                          selectedDetail.item,
                          reloadAll,
                          openSource,
                        )
                      : undefined
                  }
                  attentionReply={renderAttentionReply?.(
                    selectedDetail.item,
                    reloadAll,
                  )}
                  workspaces={workspaces}
                  workspacesLoaded={workspacesLoaded}
                  operations={operations.value ?? []}
                />
              )}
            </ItemConversation>
          ) : (
            <>
              <ItemPaneHeader onBack={backToList} title={row?.text} />
              <div className="p-4">
                {detail.error ? (
                  <Alert title={t("items.detail.loadFailed")} tone="error">
                    {detail.error}
                  </Alert>
                ) : (
                  <Skeleton label={t("loading")} rows={3} />
                )}
              </div>
            </>
          )
        ) : visibleItems.length ? (
          <EmptyState
            body={t("items.page.selectBody")}
            size="pane"
            title={t("items.page.selectTitle")}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The open items' view, behind one icon button beside the search: group the
 * rest by date or by workspace, and show only the starred items. The button
 * is filled while the view is not the default one.
 */
function ItemsViewMenu({
  view,
  onChange,
}: {
  view: ItemsView;
  onChange: (next: ItemsView) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const changed = view.groupBy !== "date" || view.onlyStarred;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={t("items.view.label")}
          className="flex-none"
          data-changed={changed || undefined}
          size="icon"
          title={t("items.view.label")}
          variant={changed ? "secondary" : "ghost"}
        >
          <SlidersHorizontal aria-hidden="true" size={16} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={t("items.view.label")}>
        <DropdownMenuLabel>{t("items.view.groupBy")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          onValueChange={(groupBy) =>
            onChange({
              ...view,
              groupBy: groupBy === "workspace" ? "workspace" : "date",
            })
          }
          value={view.groupBy}
        >
          <DropdownMenuRadioItem value="date">
            {t("items.view.byDate")}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="workspace">
            {t("items.view.byWorkspace")}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={view.onlyStarred}
          onCheckedChange={(checked) =>
            onChange({ ...view, onlyStarred: checked === true })
          }
        >
          {t("items.view.onlyStarred")}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The inclusive date range shown to the reader. */
function describeRange(
  bounds: { from?: string; to?: string },
  t: TFunction<"personalAgent">,
): string {
  if (!bounds.from && !bounds.to) return t("items.range.all");
  const first = bounds.from ? dateOnly(bounds.from) : "";
  // The window is half-open. Show the last day inside it.
  const last = bounds.to
    ? dateOnly(new Date(Date.parse(bounds.to) - 1).toISOString())
    : "";
  return `${first} – ${last}`;
}

/** At most this many assistants' overviews are kept for the rows shown. */
const warmAssistantLimit = 4;

/**
 * Keeps the overviews of the assistants the rows belong to while the page
 * shows them, so opening an item finds its assistant already read (its
 * conversation does not wait for it either way).
 */
function useWarmAssistants(
  items: readonly PersonalAgentItem[],
  assistantId: string | undefined,
): void {
  const ids = [
    ...new Set([
      ...(assistantId ? [assistantId] : []),
      ...items.flatMap((item) => (item.assistantId ? [item.assistantId] : [])),
    ]),
  ]
    .slice(0, warmAssistantLimit)
    .join("\n");
  const params = useMemo(
    () =>
      ids
        .split("\n")
        .filter(Boolean)
        .map((id) => ({ assistantId: id })),
    [ids],
  );
  useLiveEach(assistantOverview, params);
}

/** A value that follows its source after `delayMs` of no change. */
function useDebounced<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
