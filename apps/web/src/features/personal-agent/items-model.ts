import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
  PersonalAgentItemReport,
  PersonalAgentItemReportKind,
} from "@bd777/foundry-protocol";

// 「事项」 as the side card and the items page read it: dates, ranges,
// headlines and counts of stored facts. What is happening on an item is its
// activity (item-activity.ts), never derived here.

/** Local midnight at the start of `now`'s day. */
export function startOfLocalDay(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Local Monday 00:00 of the week `now` falls in (weeks start on Monday). */
export function startOfLocalWeek(now = new Date()): Date {
  const day = startOfLocalDay(now);
  const sinceMonday = (day.getDay() + 6) % 7;
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate() - sinceMonday,
  );
}

export type RangePreset = "today" | "week" | "lastWeek" | "month" | "all";

export const rangePresets: RangePreset[] = [
  "today",
  "week",
  "lastWeek",
  "month",
  "all",
];

/**
 * The half-open [from, to) window a preset covers, in RFC 3339; `all` has
 * no bounds. Items are matched by their last update.
 */
export function rangeFor(
  preset: RangePreset,
  now = new Date(),
): { from?: string; to?: string } {
  const day = startOfLocalDay(now);
  const week = startOfLocalWeek(now);
  const bounds = (from: Date, to: Date) => ({
    from: from.toISOString(),
    to: to.toISOString(),
  });
  switch (preset) {
    case "today":
      return bounds(
        day,
        new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1),
      );
    case "week":
      return bounds(
        week,
        new Date(week.getFullYear(), week.getMonth(), week.getDate() + 7),
      );
    case "lastWeek":
      return bounds(
        new Date(week.getFullYear(), week.getMonth(), week.getDate() - 7),
        week,
      );
    case "month":
      return bounds(
        new Date(now.getFullYear(), now.getMonth(), 1),
        new Date(now.getFullYear(), now.getMonth() + 1, 1),
      );
    case "all":
      return {};
  }
}

/**
 * The window of a custom range: two local calendar days (YYYY-MM-DD), both
 * included. A missing or unreadable day leaves that side open.
 */
export function customRange(
  fromDay: string,
  toDay: string,
): { from?: string; to?: string } {
  const start = localDayFrom(fromDay);
  const end = localDayFrom(toDay);
  return {
    ...(start ? { from: start.toISOString() } : {}),
    ...(end
      ? {
          to: new Date(
            end.getFullYear(),
            end.getMonth(),
            end.getDate() + 1,
          ).toISOString(),
        }
      : {}),
  };
}

function localDayFrom(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/** Items closed since the start of today: the side card's 「已结束」 fold. */
export function closedToday(
  items: PersonalAgentItem[],
  now = new Date(),
): PersonalAgentItem[] {
  const dayStart = startOfLocalDay(now).getTime();
  return items.filter((item) => {
    if (item.status === "open" || !item.closedAt) return false;
    const closed = Date.parse(item.closedAt);
    return Number.isFinite(closed) && closed >= dayStart;
  });
}

/** Where the day of an item's last update sits, relative to today. */
export type DayRelation = "today" | "yesterday" | "earlier";

export interface ItemDayGroup {
  key: string;
  day: Date;
  relation: DayRelation;
  items: PersonalAgentItem[];
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * Items grouped by the local day of their last update, newest day first;
 * each group keeps the order the server gave (newest updated first).
 */
export function groupByDay(
  items: PersonalAgentItem[],
  now = new Date(),
): ItemDayGroup[] {
  const today = startOfLocalDay(now);
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  );
  const groups = new Map<string, ItemDayGroup>();
  for (const item of items) {
    const updated = new Date(item.updatedAt);
    if (!Number.isFinite(updated.getTime())) continue;
    const key = localDayKey(updated);
    let group = groups.get(key);
    if (!group) {
      const day = startOfLocalDay(updated);
      const relation: DayRelation =
        localDayKey(day) === localDayKey(today)
          ? "today"
          : localDayKey(day) === localDayKey(yesterday)
            ? "yesterday"
            : "earlier";
      group = { key, day, relation, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()].sort((a, b) => b.day.getTime() - a.day.getTime());
}

/** How the items list groups what is not pinned: by day, or by home workspace. */
export type ItemsGroupBy = "date" | "workspace";

export interface ItemWorkspaceGroup {
  /** The home workspace; "" for the assistant's inbox (no home). */
  workspaceId: string;
  items: PersonalAgentItem[];
}

/**
 * Items grouped by their home workspace, the inbox ("") for those without
 * one; the group with the most recent update first, each keeping the order
 * the server gave.
 */
export function groupByWorkspace(
  items: PersonalAgentItem[],
): ItemWorkspaceGroup[] {
  const groups = new Map<string, ItemWorkspaceGroup & { latest: number }>();
  for (const item of items) {
    const workspaceId = item.homeWorkspaceId ?? "";
    const updated = Date.parse(item.updatedAt);
    let group = groups.get(workspaceId);
    if (!group) {
      group = { workspaceId, items: [], latest: Number.NEGATIVE_INFINITY };
      groups.set(workspaceId, group);
    }
    group.items.push(item);
    if (Number.isFinite(updated))
      group.latest = Math.max(group.latest, updated);
  }
  return [...groups.values()]
    .sort((a, b) => b.latest - a.latest)
    .map(({ workspaceId, items: grouped }) => ({
      workspaceId,
      items: grouped,
    }));
}

/** Items split by the person's star, each part in the order given. */
export function splitByStar<T extends Pick<PersonalAgentItem, "starred">>(
  items: readonly T[],
): { starred: T[]; rest: T[] } {
  const starred: T[] = [];
  const rest: T[] = [];
  for (const item of items) (item.starred ? starred : rest).push(item);
  return { starred, rest };
}

/** The first non-empty line of a summary, without Markdown list or heading marks. */
export function summaryHeadline(summary: string | undefined): string {
  for (const line of (summary ?? "").split(/\r?\n/)) {
    const text = line.replace(/^\s*(?:#+|[-*+]|\d+\.)\s*/, "").trim();
    if (text) return text;
  }
  return "";
}

/**
 * The one-line conclusion of a finished item: its summary first, then the
 * latest delivered deliverable's conclusion (or text), then recorded evidence.
 */
export function itemConclusionHeadline(item: PersonalAgentItem): string {
  const fromSummary = summaryHeadline(item.summary);
  if (fromSummary) return fromSummary;
  const deliverables = item.plan?.deliverables ?? [];
  for (let i = deliverables.length - 1; i >= 0; i--) {
    const d = deliverables[i]!;
    if (d.state !== "delivered") continue;
    const fromConclusion =
      summaryHeadline(d.conclusion) || summaryHeadline(d.text);
    if (fromConclusion) return fromConclusion;
  }
  const evidence = item.plan?.evidence ?? [];
  for (let i = evidence.length - 1; i >= 0; i--) {
    const fromEvidence = summaryHeadline(evidence[i]?.summary);
    if (fromEvidence) return fromEvidence;
  }
  return "";
}

/** The sessions an item's helpers run; the side card hides them from 「其他执行」. */
export function linkedSessionIds(items: PersonalAgentItem[]): Set<string> {
  return new Set(items.flatMap((item) => item.helpers.map((h) => h.sessionId)));
}

export interface ReportLabels {
  title: string;
  /** The range, already formatted for the reader. */
  range: string;
  summary: string;
  groups: Record<PersonalAgentItemReportKind, string>;
  owners: Record<PersonalAgentItem["owner"], string>;
  updated: string;
  closed: string;
  empty: string;
}

function localDate(iso: string | undefined): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "";
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

/**
 * The review as Markdown, built only from the report's data: counts, then
 * the items under each group with the first line of their summary.
 */
export function reportMarkdown(
  report: PersonalAgentItemReport,
  labels: ReportLabels,
): string {
  const lines = [`# ${labels.title}`, "", labels.range];
  const populated = report.groups.filter((group) => group.items.length > 0);
  lines.push("", populated.length ? labels.summary : labels.empty);
  for (const group of populated) {
    lines.push("", `## ${labels.groups[group.kind]} (${group.items.length})`);
    for (const item of group.items) {
      const dates = [
        `${labels.updated} ${localDate(item.updatedAt)}`,
        item.closedAt ? `${labels.closed} ${localDate(item.closedAt)}` : "",
      ].filter(Boolean);
      lines.push(
        "",
        `- **${item.text}** (${labels.owners[item.owner]}; ${dates.join("; ")})`,
      );
      const headline = summaryHeadline(item.summary);
      if (headline) lines.push(`  ${headline}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** "11/13 12:05 PM": the short local date and time, in the reader's language. */
export function shortWhen(iso: string | undefined, language: string): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "";
  return new Intl.DateTimeFormat(language, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
}

/** The filter value of the items without a home workspace, the assistant's inbox. */
export const inboxFilter = "inbox";

/** The list query of a workspace filter: "", the inbox or a workspace id. */
export function itemsFilterQuery(filter: string): {
  workspace?: string;
  inbox?: boolean;
} {
  if (!filter) return {};
  return filter === inboxFilter ? { inbox: true } : { workspace: filter };
}

/**
 * A delivery Foundry refused because it could not check its files (their
 * computer offline or not answering), which the person has not accepted.
 */
export function uncheckedDelivery(value: PersonalAgentItemDeliverable) {
  const record = value.uncheckedDelivery;
  return record && !record.acceptedAt ? record : undefined;
}

/**
 * A delivered deliverable the person has not accepted yet, or a delivery
 * Foundry could not check that only the person can accept.
 */
export function awaitsAcceptance(value: PersonalAgentItemDeliverable): boolean {
  return (
    (value.state === "delivered" && !value.acceptedAt) ||
    Boolean(uncheckedDelivery(value))
  );
}

export function deliverableCount(item: PersonalAgentItem) {
  const rows = item.plan?.deliverables;
  if (!rows?.length) return undefined;
  return {
    delivered: rows.filter(({ state }) => state === "delivered").length,
    total: rows.filter(({ state }) => state !== "dropped").length,
    /** Waiting for the person's acceptance: secondary text, never a request. */
    awaiting: item.archivedAt ? 0 : rows.filter(awaitsAcceptance).length,
  };
}
