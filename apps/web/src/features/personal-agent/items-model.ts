import type {
  PersonalAgentItem,
  PersonalAgentItemHelper,
  PersonalAgentOperationSummary,
  PersonalAgentItemReport,
  PersonalAgentItemReportKind,
} from "@bd777/foundry-protocol";

// 「事项」 as the side card and the items page read it. Everything here is
// derived from stored facts (owner, status, helpers, times); nothing decides
// what an item means.

/** The state shown by the item's lead and status text. */
export type ItemMark =
  | { kind: "person" }
  | { kind: "closed"; state: "done" | "dropped" }
  | {
      kind: "assistant";
      state: "asking";
      count: number;
      helper?: PersonalAgentItemHelper;
    }
  | {
      kind: "assistant";
      state: "running" | "queued";
      helper: PersonalAgentItemHelper;
    }
  | { kind: "assistant"; state: "idle" };

export function itemMark(item: PersonalAgentItem): ItemMark {
  if (item.status !== "open") return { kind: "closed", state: item.status };
  if (item.owner === "person") return { kind: "person" };
  const asking = item.helpers.filter((helper) => helper.status === "asking");
  // The Needs you entries can already include the helpers' questions.
  const count =
    item.needsYou?.filter((entry) => entry.source !== "notice").length ??
    asking.length;
  if (count > 0)
    return { kind: "assistant", state: "asking", count, helper: asking[0] };
  const running = item.helpers.find((helper) => helper.status === "running");
  if (running) return { kind: "assistant", state: "running", helper: running };
  const queued = item.helpers.find((helper) => helper.status === "queued");
  if (queued) return { kind: "assistant", state: "queued", helper: queued };
  return { kind: "assistant", state: "idle" };
}

export { hasUnreadReply } from "../../lib/item-replies";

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

export function deliverableCount(item: PersonalAgentItem) {
  const rows = item.plan?.deliverables;
  if (!rows?.length) return undefined;
  return {
    delivered: rows.filter(({ state }) => state === "delivered").length,
    total: rows.filter(({ state }) => state !== "dropped").length,
  };
}

/**
 * The step dispatched for an item that no session took yet: its latest
 * operation while it is still being sent or waits, or when it failed before
 * any session started.
 */
export function itemDispatch(
  item: PersonalAgentItem,
  operations: PersonalAgentOperationSummary[],
): PersonalAgentOperationSummary | undefined {
  if (item.status !== "open") return undefined;
  const latest = operations
    .filter((op) => op.itemId === item.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!latest || latest.sessionId) return undefined;
  return ["pending", "dispatching", "waiting", "failed"].includes(latest.status)
    ? latest
    : undefined;
}

/** What actually runs for an open item: a helper, a step being sent, a stalled or failed step, or nothing. */
export type ItemRunState =
  | "running"
  | "queued"
  | "dispatching"
  | "stalled"
  | "dispatchFailed"
  | "notRunning";

export function itemRunState(
  item: PersonalAgentItem,
  operations: PersonalAgentOperationSummary[],
): ItemRunState {
  if (item.helpers.some((helper) => helper.status === "running"))
    return "running";
  if (item.helpers.some((helper) => helper.status === "queued"))
    return "queued";
  switch (itemDispatch(item, operations)?.status) {
    case "pending":
    case "dispatching":
      return "dispatching";
    case "waiting":
      return "stalled";
    case "failed":
      return "dispatchFailed";
    default:
      return "notRunning";
  }
}

/** Operation reasons with their own text under `planning.reasons`. */
const operationReasons = [
  "existing_owner_busy",
  "worker_update_required",
  "owner_configuration_differs",
  "execution_configuration_unavailable",
  "device_offline",
  "assistant_paused",
  "dependency_pending",
  "existing_owner_conflict",
  "owner_permission_required",
  "dispatch_unavailable",
  "execution_completed_requires_evidence",
  "execution_failed",
  "execution_cancelled",
  "intent_changed",
  "owner_input_changed_requires_evidence",
  "execution_policy_limit",
  "cancelled_before_dispatch",
];

/** The `planning.reasons` key of an operation reason; undefined when it has none (show the code). */
export function operationReasonKey(reason?: string): string | undefined {
  const code = reason?.split(":")[0] ?? "";
  return operationReasons.includes(code) ? code : undefined;
}

/** Whole minutes an operation has waited for its current reason, at `now`. */
export function operationWaitMinutes(
  op: Pick<PersonalAgentOperationSummary, "waitingSince">,
  now = new Date(),
): number | undefined {
  if (!op.waitingSince) return undefined;
  const since = Date.parse(op.waitingSince);
  return Number.isNaN(since)
    ? undefined
    : Math.max(0, Math.floor((now.getTime() - since) / 60_000));
}
