import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Check,
  Circle,
  CircleAlert,
  CircleDashed,
  CircleHelp,
  CirclePause,
  Clock,
  Eye,
  LoaderCircle,
  MessageSquareText,
  Minus,
  Star,
  TriangleAlert,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import type {
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { ContextRowIcon } from "../../components/ui/context-card";
import { Checkbox } from "../../components/ui/field";
import { Tooltip } from "../../components/ui/tooltip";
import {
  itemActivity,
  sessionStatus,
  type ActivityMarkKind,
  type ActivityTone,
} from "./item-activity";
import { shortWhen } from "./items-model";

/** Who has the item, in the person's words. */
export function ownerLabel(
  owner: PersonalAgentItem["owner"],
  t: TFunction<"personalAgent">,
): string {
  return t(owner === "person" ? "items.card.you" : "items.owner.assistant");
}

/** When the person said the item happens: their words, with the local time when it is known. */
export function whenLabel(
  item: PersonalAgentItem,
  language: string,
  t: TFunction<"personalAgent">,
): string {
  const at = shortWhen(item.at, language);
  if (item.when && at)
    return t("items.detail.whenBoth", { when: item.when, at });
  return item.when || at;
}

/** Where the item started, in names the person knows; never ids. */
export function originLabel(
  item: PersonalAgentItem,
  t: TFunction<"personalAgent">,
): string {
  const origin = item.origin;
  if (!origin) return "";
  if (origin.kind === "channel")
    return origin.requester
      ? t("items.origin.channel", {
          name: origin.name || origin.source || "",
          requester: origin.requester,
        })
      : t("items.origin.channelOnly", {
          name: origin.name || origin.source || "",
        });
  if (origin.kind === "self_chat") return t("items.origin.selfChat");
  return t("items.origin.web");
}

/**
 * A workspace an item names, by its name: no id is the assistant's inbox,
 * one the person cannot see (removed, or not shared) says so, never the id.
 * Until the workspaces are loaded (`loaded` false) an unknown one is "": not
 * known yet is not unseen.
 */
export function workspaceLabel(
  workspaceId: string | undefined,
  workspaces: WorkspaceProjection[],
  t: TFunction<"personalAgent">,
  loaded = true,
): string {
  if (!workspaceId) return t("items.home.inbox");
  const name = workspaces.find(
    (workspace) => workspace.id === workspaceId,
  )?.name;
  if (name) return name;
  return loaded ? t("items.home.removed") : "";
}

/**
 * A helper's or a session's status in words, from the one status table
 * (item-activity.ts); a status the Web does not know is shown as the server
 * names it.
 */
export function sessionStatusLabel(
  status: string,
  t: TFunction<"personalAgent">,
): string {
  const view = sessionStatus(status);
  return view.labelKey ? t(view.labelKey as never) : status;
}

/** An item's status word, for the timeline's status changes. */
export function itemStatusLabel(
  status: string | undefined,
  t: TFunction<"personalAgent">,
): string {
  switch (status) {
    case "open":
      return t("items.status.open");
    case "done":
      return t("items.status.done");
    case "dropped":
      return t("items.status.dropped");
    default:
      return status ?? "";
  }
}

/** The item's activity in words: the same state its mark shows. */
export function activityLabel(
  item: Parameters<typeof itemActivity>[0],
  t: TFunction<"personalAgent">,
): string {
  return t(itemActivity(item).labelKey as never);
}

/** The colour of an activity's words beside its mark; quiet words stay muted. */
export function activityTextClass(tone: ActivityTone): string {
  return tone === "error"
    ? "text-error-text"
    : tone === "warn"
      ? "text-warning-text"
      : "";
}

/** "New reply": the item's conversation holds an answer not yet seen. */
/** The person's star on an item: a small filled star with its name. */
export function StarMark() {
  const { t } = useTranslation("personalAgent");
  return (
    <span
      aria-label={t("items.star.starred")}
      className="inline-flex flex-none items-center text-orange"
      data-starred="true"
      role="img"
    >
      <Star aria-hidden="true" className="fill-current" size={12} />
    </span>
  );
}

export function UnreadReplyMark() {
  const { t } = useTranslation("personalAgent");
  return (
    <span
      className="inline-flex flex-none items-center gap-1 font-semibold text-accent-dark"
      data-unread-reply="true"
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-accent" />
      {t("items.unreadReply")}
    </span>
  );
}

const markIcons: Record<Exclude<ActivityMarkKind, "running">, LucideIcon> = {
  question: CircleHelp,
  reply: MessageSquareText,
  failed: CircleAlert,
  warning: TriangleAlert,
  offline: WifiOff,
  waiting: Clock,
  notStarted: CircleDashed,
  review: Eye,
  paused: CirclePause,
  todo: Circle,
  done: Check,
  dropped: Minus,
};

/**
 * The mark of an activity or a session status (item-activity.ts): a spinner
 * while work runs, a question when it waits on the person, an alert when it
 * went wrong, a tick or a dash once it ended.
 */
export function ActivityMark({
  bare = false,
  mark,
  tone,
}: {
  bare?: boolean;
  mark: ActivityMarkKind;
  tone: ActivityTone;
}) {
  if (mark === "running")
    return (
      <ContextRowIcon bare={bare} tone={tone}>
        <LoaderCircle
          aria-hidden="true"
          className="animate-spin-slow motion-reduce:animate-none"
          data-running="true"
          size={15}
        />
      </ContextRowIcon>
    );
  const Icon = markIcons[mark];
  return (
    <ContextRowIcon bare={bare} tone={tone}>
      <Icon aria-hidden="true" size={15} />
    </ContextRowIcon>
  );
}

/**
 * The lead of an item row, the same width on every row: a checkbox for an
 * open item the person owns (tick = done), otherwise the mark of its
 * activity.
 */
export function ItemLead({
  busy = false,
  item,
  onTick,
}: {
  busy?: boolean;
  item: PersonalAgentItem;
  onTick?: (item: PersonalAgentItem) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const view = itemActivity(item);
  const label = t(view.labelKey as never);
  const leadClass = "flex w-7 flex-none justify-center";
  if (item.owner === "person" && item.status === "open" && !item.archivedAt) {
    return (
      <Tooltip content={label}>
        <span className={leadClass}>
          <Checkbox
            aria-description={label}
            aria-label={t("items.card.tick", { text: item.text })}
            checked={false}
            disabled={busy || !onTick}
            onChange={() => onTick?.(item)}
          />
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={label}>
      <span
        aria-label={label}
        className={leadClass}
        data-activity={view.reason ?? view.tier}
        role="img"
      >
        <ActivityMark mark={view.mark} tone={view.tone} />
      </span>
    </Tooltip>
  );
}
