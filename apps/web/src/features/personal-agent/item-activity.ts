import type {
  PersonalAgentItem,
  PersonalAgentItemActivity,
  PersonalAgentItemActivityTier,
  PersonalAgentItemHolder,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";

// The one place the Web turns an item's `activity` (derived by the Server
// from its holder, helpers, latest dispatch and requests) into what a row,
// a header or a mark shows. Nothing here decides what is happening: a view
// that wants to know whether an item runs, waits on the person or went
// wrong reads it from here, never from helpers, operations or needsYou.

/** The shape of an item's mark; items-marks.tsx draws each one. */
export type ActivityMarkKind =
  | "question"
  | "reply"
  | "failed"
  | "warning"
  | "offline"
  | "running"
  | "waiting"
  | "notStarted"
  | "review"
  | "paused"
  | "todo"
  | "done"
  | "dropped";

/** The colour that goes with a mark (IconBox tones); never the only signal. */
export type ActivityTone = "warn" | "error" | "neutral" | "muted" | "green";

/** Where a row sits in the items list: pinned under 「需要你」, or by date. */
export type ActivityGroup = "needsYou" | "byDate";

interface ReasonSpec {
  tier: PersonalAgentItemActivityTier;
  mark: ActivityMarkKind;
  tone: ActivityTone;
}

/**
 * Every reason the Server gives (item.DeriveActivity), by tier: you (现在看),
 * attention (去查一下), running and quiet (不用管). The Server's Go constants
 * are the source of truth; a reason this build does not know falls back to
 * its tier.
 */
export const activityReasons = {
  request: { tier: "you", mark: "question", tone: "warn" },
  unread_answer: { tier: "you", mark: "reply", tone: "warn" },
  holder_failed: { tier: "attention", mark: "failed", tone: "error" },
  helper_failed: { tier: "attention", mark: "failed", tone: "error" },
  helper_stuck: { tier: "attention", mark: "warning", tone: "warn" },
  dispatch_failed: { tier: "attention", mark: "failed", tone: "error" },
  dispatch_cancelled: { tier: "attention", mark: "warning", tone: "warn" },
  device_offline: { tier: "attention", mark: "offline", tone: "warn" },
  claimed_working_idle: { tier: "attention", mark: "warning", tone: "warn" },
  holder_running: { tier: "running", mark: "running", tone: "neutral" },
  helper_running: { tier: "running", mark: "running", tone: "neutral" },
  dispatching: { tier: "running", mark: "running", tone: "neutral" },
  assistant_answering: { tier: "running", mark: "running", tone: "neutral" },
  waiting_external: { tier: "quiet", mark: "waiting", tone: "muted" },
  not_started: { tier: "quiet", mark: "notStarted", tone: "muted" },
  in_review: { tier: "quiet", mark: "review", tone: "muted" },
  paused: { tier: "quiet", mark: "paused", tone: "muted" },
  person_owned: { tier: "quiet", mark: "todo", tone: "muted" },
  closed: { tier: "quiet", mark: "done", tone: "green" },
} as const satisfies Record<string, ReasonSpec>;

export type ActivityReason = keyof typeof activityReasons;

const tierFallback: Record<PersonalAgentItemActivityTier, ReasonSpec> = {
  you: { tier: "you", mark: "question", tone: "warn" },
  attention: { tier: "attention", mark: "warning", tone: "warn" },
  running: { tier: "running", mark: "running", tone: "neutral" },
  quiet: { tier: "quiet", mark: "paused", tone: "muted" },
};

/** What an item shows of its activity. */
export interface ItemActivityView {
  tier: PersonalAgentItemActivityTier;
  /** A known reason; undefined for one this build does not know. */
  reason?: ActivityReason;
  mark: ActivityMarkKind;
  tone: ActivityTone;
  group: ActivityGroup;
  /** The `personalAgent` key of its status word. */
  labelKey: string;
  /** The `personalAgent` key of its plain-language explanation (attention and you). */
  explainKey?: string;
  /** The session the activity is about, when one. */
  sessionId?: string;
  since?: string;
}

type ActivityItem = Pick<
  PersonalAgentItem,
  "status" | "activity" | "owner" | "archivedAt"
>;

function isReason(value: string | undefined): value is ActivityReason {
  return value !== undefined && Object.hasOwn(activityReasons, value);
}

/**
 * The item's activity as the Web shows it. An item read from a Server that
 * gives no activity (an old build) is shown by its stored status and owner
 * only, never by guessing from its helpers.
 */
export function itemActivity(item: ActivityItem): ItemActivityView {
  const activity: PersonalAgentItemActivity | undefined =
    item.activity ??
    (item.status !== "open" || item.archivedAt
      ? { tier: "quiet", reason: "closed" }
      : item.owner === "person"
        ? { tier: "quiet", reason: "person_owned" }
        : undefined);
  if (!activity)
    return {
      tier: "quiet",
      mark: "paused",
      tone: "muted",
      group: "byDate",
      labelKey: "items.status.open",
    };
  const reason = isReason(activity.reason) ? activity.reason : undefined;
  const spec: ReasonSpec = reason
    ? activityReasons[reason]
    : tierFallback[activity.tier];
  const tier = reason ? spec.tier : activity.tier;
  const closed = reason === "closed";
  const dropped = closed && item.status === "dropped";
  return {
    tier,
    ...(reason ? { reason } : {}),
    mark: dropped ? "dropped" : spec.mark,
    tone: dropped ? "muted" : spec.tone,
    group: tier === "you" || tier === "attention" ? "needsYou" : "byDate",
    labelKey: closed
      ? `items.status.${item.status === "open" ? "open" : item.status}`
      : reason
        ? `items.activity.label.${reason}`
        : `items.activity.tier.${activity.tier}`,
    ...(reason && (tier === "attention" || tier === "you")
      ? { explainKey: `items.activity.explain.${reason}` }
      : {}),
    ...(activity.sessionId ? { sessionId: activity.sessionId } : {}),
    ...(activity.since ? { since: activity.since } : {}),
  };
}

/** Items split for the list: those that need the person first, the rest after. */
export function splitByActivity<T extends ActivityItem>(
  items: readonly T[],
): { needsYou: T[]; rest: T[] } {
  const you: T[] = [];
  const attention: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    const view = itemActivity(item);
    if (view.tier === "you") you.push(item);
    else if (view.tier === "attention") attention.push(item);
    else rest.push(item);
  }
  return { needsYou: [...you, ...attention], rest };
}

/**
 * The helper the activity names (a running, failed or stuck one): its title
 * or workspace is the row's secondary detail.
 */
export function activityHelper(
  item: Pick<PersonalAgentItem, "helpers" | "activity">,
): PersonalAgentItem["helpers"][number] | undefined {
  const sessionId = item.activity?.sessionId;
  return sessionId
    ? item.helpers?.find((helper) => helper.sessionId === sessionId)
    : undefined;
}

/** The activity concerns the item's dispatched step rather than a session. */
export function activityConcernsDispatch(view: ItemActivityView): boolean {
  return (
    view.reason === "dispatching" ||
    view.reason === "dispatch_failed" ||
    view.reason === "dispatch_cancelled" ||
    (view.reason === "device_offline" && !view.sessionId)
  );
}

/**
 * The dispatched step the item's activity speaks of (being sent, held up,
 * failed or cancelled), with its own reason and actions; undefined when the
 * activity is about something else.
 */
export function activityOperation(
  item: Pick<
    PersonalAgentItem,
    "id" | "status" | "activity" | "owner" | "archivedAt"
  >,
  operations: readonly PersonalAgentOperationSummary[],
): PersonalAgentOperationSummary | undefined {
  return activityConcernsDispatch(itemActivity(item))
    ? latestItemOperation(item.id, operations)
    : undefined;
}

/** The item's newest dispatched step. */
export function latestItemOperation(
  itemId: string,
  operations: readonly PersonalAgentOperationSummary[],
): PersonalAgentOperationSummary | undefined {
  let latest: PersonalAgentOperationSummary | undefined;
  for (const op of operations)
    if (op.itemId === itemId && (!latest || op.createdAt > latest.createdAt))
      latest = op;
  return latest;
}

/** A session's state as rows show it: helper and holder statuses alike. */
export type SessionStatusKind =
  | "queued"
  | "running"
  | "blocked"
  | "asking"
  | "idle"
  | "done"
  | "failed"
  | "cancelled";

export interface SessionStatusView {
  kind?: SessionStatusKind;
  /** The `personalAgent` key of its word; undefined shows the raw status. */
  labelKey?: string;
  mark: ActivityMarkKind;
  tone: ActivityTone;
  /** Work is under way or waits to go on (it counts as active). */
  active: boolean;
}

/**
 * The one status table for helper and session statuses: a helper's (queued,
 * running, asking, done, failed, cancelled, blocked) and a session's
 * (completed, canceled) name the same states.
 */
const sessionStatuses: Record<
  SessionStatusKind,
  Omit<SessionStatusView, "kind">
> = {
  queued: {
    labelKey: "items.helper.status.queued",
    mark: "running",
    tone: "neutral",
    active: true,
  },
  running: {
    labelKey: "items.helper.status.running",
    mark: "running",
    tone: "neutral",
    active: true,
  },
  blocked: {
    labelKey: "items.helper.status.blocked",
    mark: "warning",
    tone: "warn",
    active: true,
  },
  asking: {
    labelKey: "items.helper.status.asking",
    mark: "question",
    tone: "warn",
    active: true,
  },
  idle: {
    labelKey: "items.helper.status.idle",
    mark: "paused",
    tone: "muted",
    active: false,
  },
  done: {
    labelKey: "items.helper.status.done",
    mark: "done",
    tone: "green",
    active: false,
  },
  failed: {
    labelKey: "items.helper.status.failed",
    mark: "failed",
    tone: "error",
    active: false,
  },
  cancelled: {
    labelKey: "items.helper.status.cancelled",
    mark: "dropped",
    tone: "muted",
    active: false,
  },
};

const statusAliases: Record<string, SessionStatusKind> = {
  completed: "done",
  canceled: "cancelled",
};

export function sessionStatus(status: string | undefined): SessionStatusView {
  const kind =
    status && Object.hasOwn(sessionStatuses, status)
      ? (status as SessionStatusKind)
      : status
        ? statusAliases[status]
        : undefined;
  if (!kind) return { mark: "waiting", tone: "muted", active: false };
  return { kind, ...sessionStatuses[kind] };
}

/**
 * The holder's state: its session's status, except that a holder whose
 * latest turn failed and that is not running again shows the failure, and
 * one whose turn completed waits for the next message (idle), not done.
 */
export function holderStatus(
  holder: PersonalAgentItemHolder,
): SessionStatusView {
  const view = sessionStatus(holder.status);
  if (holder.lastTurnFailed && !view.active)
    return {
      ...sessionStatuses.failed,
      kind: "failed",
      labelKey: "items.helper.status.lastTurnFailed",
    };
  if (view.kind === "done") return { kind: "idle", ...sessionStatuses.idle };
  return view;
}

/** Operation reasons with their own text under `planning.reasons`. */
const operationReasons = new Set([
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
]);

/** The `planning.reasons` key of an operation reason; undefined when it has none (show the code). */
export function operationReasonKey(reason?: string): string | undefined {
  const code = reason?.split(":")[0] ?? "";
  return operationReasons.has(code) ? `planning.reasons.${code}` : undefined;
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
