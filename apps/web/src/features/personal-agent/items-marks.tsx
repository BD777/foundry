import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Check,
  CircleHelp,
  CirclePause,
  LoaderCircle,
  Minus,
} from "lucide-react";
import type {
  PersonalAgentItem,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { ContextRowIcon } from "../../components/ui/context-card";
import { Checkbox } from "../../components/ui/field";
import { Tooltip } from "../../components/ui/tooltip";
import { itemMark, shortWhen, type ItemMark } from "./items-model";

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

/** A helper's status in words; a status the Web does not know is shown as the server names it. */
export function helperStatusLabel(
  status: string,
  t: TFunction<"personalAgent">,
): string {
  switch (status) {
    case "queued":
      return t("items.helper.status.queued");
    case "running":
      return t("items.helper.status.running");
    case "asking":
      return t("items.helper.status.asking");
    case "blocked":
      return t("items.helper.status.blocked");
    case "done":
      return t("items.helper.status.done");
    case "failed":
      return t("items.helper.status.failed");
    case "cancelled":
      return t("items.helper.status.cancelled");
    default:
      return status;
  }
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

/** The localized label for the same derived state as the row icon. */
export function stateLabel(
  item: PersonalAgentItem,
  t: TFunction<"personalAgent">,
): string {
  return markLabel(itemMark(item), t);
}

function markLabel(mark: ItemMark, t: TFunction<"personalAgent">): string {
  if (mark.kind === "person") return t("items.detail.yourTodo");
  if (mark.kind === "closed") return itemStatusLabel(mark.state, t);
  switch (mark.state) {
    case "asking":
      return t("items.needsYou.count", { count: mark.count });
    case "running":
      return t("items.detail.assistantWorking");
    case "queued":
      return t("items.helper.status.queued");
    case "idle":
      return t("items.detail.assistantIdle");
  }
}

/** "New reply": the item's conversation holds an answer not yet seen. */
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

/** A question for waiting, a spinner for active or queued work, or a pause for idle. */
export function AssistantMark({
  state,
  bare = false,
}: {
  bare?: boolean;
  state: Extract<ItemMark, { kind: "assistant" }>["state"];
}) {
  if (state === "asking")
    return (
      <ContextRowIcon bare={bare} tone="warn">
        <CircleHelp aria-hidden="true" size={15} />
      </ContextRowIcon>
    );
  if (state === "running" || state === "queued")
    return (
      <ContextRowIcon bare={bare} tone="neutral">
        <LoaderCircle
          aria-hidden="true"
          className="animate-spin-slow motion-reduce:animate-none"
          size={15}
        />
      </ContextRowIcon>
    );
  return (
    <ContextRowIcon bare={bare} tone="muted">
      <CirclePause aria-hidden="true" size={15} />
    </ContextRowIcon>
  );
}

/** A closed item's mark: done is a tick, dropped a dash. */
export function ClosedMark({
  done,
  bare = false,
}: {
  done: boolean;
  bare?: boolean;
}) {
  return done ? (
    <ContextRowIcon bare={bare} tone="green">
      <Check aria-hidden="true" size={15} />
    </ContextRowIcon>
  ) : (
    <ContextRowIcon bare={bare} tone="muted">
      <Minus aria-hidden="true" size={15} />
    </ContextRowIcon>
  );
}

/**
 * The lead of an item row, the same width on every row: a checkbox for an
 * open item the person owns (tick = done), the assistant's state for one
 * it owns, and a tick or dash once it is closed.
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
  const mark = itemMark(item);
  const label = markLabel(mark, t);
  const leadClass = "flex w-7 flex-none justify-center";
  if (mark.kind === "person") {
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
      <span aria-label={label} className={leadClass} role="img">
        {mark.kind === "closed" ? (
          <ClosedMark done={mark.state === "done"} />
        ) : (
          <AssistantMark state={mark.state} />
        )}
      </span>
    </Tooltip>
  );
}
