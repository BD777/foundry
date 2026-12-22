import type {
  PersonalAgentItem,
  PersonalAgentItemEvent,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import type { TFunction } from "i18next";
import { Trans } from "react-i18next";
import { AppLink } from "../../components/ui/app-link";
import { buttonVariants } from "../../components/ui/button";
import { itemHref } from "../../lib/in-app-navigation";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import {
  sessionStatusLabel,
  itemStatusLabel,
  workspaceLabel,
} from "./items-marks";
import { shortWhen } from "./items-model";

export function ItemHistory({
  item,
  sorted,
  language,
  t,
  workspaces,
  workspacesLoaded,
}: {
  item: PersonalAgentItem;
  sorted: PersonalAgentItemEvent[];
  language: string;
  t: TFunction<"personalAgent">;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
}) {
  return (
    <div className="grid min-w-0 gap-5">
      <ol className="grid gap-1.5 text-sm">
        {sorted.map((event) => (
          <TimelineRow
            event={event}
            item={item}
            key={event.id}
            language={language}
            t={t}
            workspaces={workspaces}
            workspacesLoaded={workspacesLoaded}
          />
        ))}
      </ol>
      <dl className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
        <TimeRow
          label={t("items.detail.created")}
          language={language}
          value={item.createdAt}
        />
        <TimeRow
          label={t("items.detail.updated")}
          language={language}
          value={item.updatedAt}
        />
        {item.closedAt ? (
          <TimeRow
            label={t("items.detail.closed")}
            language={language}
            value={item.closedAt}
          />
        ) : null}
        {item.archivedAt ? (
          <TimeRow
            label={t("items.detail.archived")}
            language={language}
            value={item.archivedAt}
          />
        ) : null}
      </dl>
    </div>
  );
}

/** A time as the short date and clock, relative to now; the full time on hover. */
function TimeRow({
  label,
  language,
  value,
}: {
  label: string;
  language: string;
  value: string;
}) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="text-ink">
        <time dateTime={value} title={fullWhen(value)}>
          {shortWhen(value, language)}
        </time>
        <span className="ms-2 text-ink-faint">{relativeWhen(value)}</span>
      </dd>
    </div>
  );
}

function TimelineRow({
  event,
  item,
  language,
  t,
  workspaces,
  workspacesLoaded,
}: {
  event: PersonalAgentItemEvent;
  item: PersonalAgentItem;
  language: string;
  t: TFunction<"personalAgent">;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
}) {
  const actor: Record<PersonalAgentItemEvent["actor"], string> = {
    person: t("items.actor.person"),
    assistant: t("items.actor.assistant"),
    foundry: t("items.actor.foundry"),
    session: t("items.actor.session"),
  };
  const detail = event.detail;
  const deliverableTitle = (id: string) =>
    item.plan?.deliverables?.find((entry) => entry.id === id)?.text ?? id;
  return (
    <li className="grid min-w-0 gap-1 border-b border-line-soft py-2">
      <div className="flex flex-wrap gap-x-2">
        <time
          className="text-xs text-ink-faint tabular-nums"
          dateTime={event.at}
          title={fullWhen(event.at)}
        >
          {shortWhen(event.at, language)}
        </time>
        <span className="flex-none text-xs text-ink-muted">
          {actor[event.actor]}
        </span>
      </div>
      <p className="min-w-0 text-sm text-ink wrap-anywhere">
        {itemEventLabel(event, t, workspaces, workspacesLoaded)}
      </p>
      {detail?.deliverableId ? (
        <p className="text-sm text-ink-muted wrap-anywhere">
          {deliverableTitle(detail.deliverableId)}
        </p>
      ) : null}
      {detail?.reason && event.kind === "status_changed" ? (
        <p className="text-sm text-ink-muted wrap-anywhere">{detail.reason}</p>
      ) : null}
      {detail?.quote && event.kind === "deliverable_rejected" ? (
        <p className="text-sm whitespace-pre-wrap text-ink-muted wrap-anywhere">
          {detail.quote}
        </p>
      ) : null}
      {detail?.deliverableChanges?.length ? (
        <ul className="grid min-w-0 gap-1 text-sm text-ink-muted">
          {detail.deliverableChanges.map((change) => (
            <li key={change.id} className="wrap-anywhere">
              <p>
                {change.afterText ??
                  change.beforeText ??
                  deliverableTitle(change.id)}
              </p>
              {change.beforeText &&
              change.afterText &&
              change.beforeText !== change.afterText ? (
                <p>
                  {t("items.event.deliverableChange", {
                    from: change.beforeText,
                    to: change.afterText,
                  })}
                </p>
              ) : null}
              {change.beforeDoneWhen &&
              change.afterDoneWhen &&
              change.beforeDoneWhen !== change.afterDoneWhen ? (
                <p>
                  {t("items.event.deliverableChange", {
                    from: change.beforeDoneWhen,
                    to: change.afterDoneWhen,
                  })}
                </p>
              ) : null}
              {change.changeReason ? <p>{change.changeReason}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function itemEventLabel(
  event: PersonalAgentItemEvent,
  t: TFunction<"personalAgent">,
  workspaces: WorkspaceProjection[],
  workspacesLoaded: boolean,
  { compact = false } = {},
) {
  const detail = event.detail ?? {};
  const owner = (value?: string) =>
    value === "person"
      ? t("items.card.you")
      : value === "assistant"
        ? t("items.owner.assistant")
        : (value ?? "");
  const title = detail.title || t("items.helper.unnamed");
  switch (event.kind) {
    case "created":
      return t("items.event.created");
    case "edited":
      return t("items.event.edited");
    case "owner_changed":
      return t("items.event.ownerChanged", {
        from: owner(detail.from),
        to: owner(detail.to),
      });
    case "status_changed":
      return t("items.event.statusChanged", {
        from: itemStatusLabel(detail.from, t),
        to: itemStatusLabel(detail.to, t),
      });
    case "summary_updated":
      return t("items.event.summaryUpdated");
    case "session_tracked":
      return t("items.event.sessionTracked");
    case "session_untracked":
      return t("items.event.sessionUntracked");
    case "helper_started":
      return t("items.event.helperStarted", { title });
    case "helper_ended":
      return t("items.event.helperEnded", {
        title,
        status: sessionStatusLabel(detail.to ?? "done", t),
      });
    case "needs_you_opened":
      return !compact && detail.title
        ? t("items.event.needsYouOpenedFor", { what: detail.title })
        : t("items.event.needsYouOpened");
    case "needs_you_answered":
      return !compact && detail.quote
        ? t("items.event.needsYouAnsweredWith", { words: detail.quote })
        : t("items.event.needsYouAnswered");
    case "archived":
      return t("items.event.archived");
    case "restored":
      return t("items.event.restored");
    case "claimed":
      return detail.from
        ? t("items.event.claimedReplaced")
        : t("items.event.claimed");
    case "released":
      return t("items.event.released");
    case "decided":
      return compact
        ? t("items.event.decisionRecorded")
        : t("items.event.decided", { decision: detail.decision ?? "" });
    case "deliverables_updated":
      return t("items.event.deliverablesUpdated");
    case "deliverable_confirmed":
      return t("items.event.deliverableConfirmed");
    case "deliverable_verified":
      return detail.verdict
        ? t(`items.deliverables.review.${detail.verdict}`)
        : t("items.event.deliverableVerified");
    case "deliverable_accepted": {
      if (detail.reason) return t("items.event.acceptedUnchecked");
      const verification = detail.verificationStale
        ? t("items.deliverables.review.stale")
        : detail.verdict
          ? t(`items.deliverables.review.${detail.verdict}`)
          : t("items.event.noVerification");
      return compact
        ? t("items.event.deliverableAccepted")
        : t("items.event.deliverableAcceptedWithVerification", {
            verification,
          });
    }
    case "deliverable_rejected":
      return t("items.event.deliverableRejected");
    case "rehomed":
      return t("items.event.rehomed", {
        from:
          workspaceLabel(detail.from, workspaces, t, workspacesLoaded) ||
          t("loading"),
        to:
          workspaceLabel(detail.to, workspaces, t, workspacesLoaded) ||
          t("loading"),
      });
    case "dispatch_cancelled":
      return t("items.event.dispatchCancelled", { title });
    case "dispatch_failed":
      return t("items.event.dispatchFailed", { title });
    case "steered":
      return !compact && detail.quote
        ? t("items.event.steeredWith", { words: detail.quote })
        : t("items.event.steered");
    case "report":
      if (detail.notice === "reminder") return t("items.event.foundryReminder");
      if (detail.notice === "item_attention")
        return t("items.event.foundryAttention");
      return detail.deliveredTo === "home"
        ? t("items.event.reportedHome")
        : detail.deliveredTo === "feishu"
          ? t("items.event.reportedFeishu")
          : t("items.event.reportedItem");
    case "spawned_item":
    case "spawned_from":
      return (
        <LinkedItemLabel
          i18nKey={
            event.kind === "spawned_item"
              ? "items.event.spawnedItem"
              : "items.event.spawnedFrom"
          }
          itemId={detail.relatedItemId}
          title={detail.title || detail.relatedItemId || ""}
        />
      );
  }
}

/**
 * An event naming another item (one this item's conversation started, or
 * the one it came from), with a link to it.
 */
function LinkedItemLabel({
  i18nKey,
  itemId,
  title,
}: {
  i18nKey: "items.event.spawnedItem" | "items.event.spawnedFrom";
  itemId?: string;
  title: string;
}) {
  return (
    <Trans
      components={{
        item: itemId ? (
          <AppLink
            className={buttonVariants({ size: "inline", variant: "link" })}
            href={itemHref(itemId)}
          />
        ) : (
          <span />
        ),
      }}
      i18nKey={i18nKey}
      ns="personalAgent"
      values={{ title }}
    />
  );
}
