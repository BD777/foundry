import type {
  PersonalAgentItem,
  PersonalAgentItemEvent,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import type { TFunction } from "i18next";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import {
  helperStatusLabel,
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
            key={event.id}
            language={language}
            t={t}
            workspaces={workspaces}
            workspacesLoaded={workspacesLoaded}
          />
        ))}
      </ol>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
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
    <>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="text-ink">
        <time dateTime={value} title={fullWhen(value)}>
          {shortWhen(value, language)}
        </time>
        <span className="ms-2 text-ink-faint">{relativeWhen(value)}</span>
      </dd>
    </>
  );
}

function TimelineRow({
  event,
  language,
  t,
  workspaces,
  workspacesLoaded,
}: {
  event: PersonalAgentItemEvent;
  language: string;
  t: TFunction<"personalAgent">;
  workspaces: WorkspaceProjection[];
  workspacesLoaded: boolean;
}) {
  const detail = event.detail ?? {};
  const actor: Record<PersonalAgentItemEvent["actor"], string> = {
    person: t("items.actor.person"),
    assistant: t("items.actor.assistant"),
    foundry: t("items.actor.foundry"),
    session: t("items.actor.session"),
  };
  const owner = (value?: string) =>
    value === "person"
      ? t("items.card.you")
      : value === "assistant"
        ? t("items.owner.assistant")
        : (value ?? "");
  const title = detail.title || t("items.helper.unnamed");
  let line: string;
  switch (event.kind) {
    case "created":
      line = t("items.event.created");
      break;
    case "edited":
      line = t("items.event.edited");
      break;
    case "owner_changed":
      line = t("items.event.ownerChanged", {
        from: owner(detail.from),
        to: owner(detail.to),
      });
      break;
    case "status_changed":
      line = t("items.event.statusChanged", {
        from: itemStatusLabel(detail.from, t),
        to: itemStatusLabel(detail.to, t),
      });
      break;
    case "summary_updated":
      line = t("items.event.summaryUpdated");
      break;
    case "session_tracked":
      line = t("items.event.sessionTracked");
      break;
    case "session_untracked":
      line = t("items.event.sessionUntracked");
      break;
    case "helper_started":
      line = t("items.event.helperStarted", { title });
      break;
    case "helper_ended":
      line = t("items.event.helperEnded", {
        title,
        status: helperStatusLabel(detail.to ?? "done", t),
      });
      break;
    case "needs_you_opened":
      line = detail.title
        ? t("items.event.needsYouOpenedFor", { what: detail.title })
        : t("items.event.needsYouOpened");
      break;
    case "needs_you_answered":
      line = detail.quote
        ? t("items.event.needsYouAnsweredWith", { words: detail.quote })
        : t("items.event.needsYouAnswered");
      break;
    case "archived":
      line = t("items.event.archived");
      break;
    case "restored":
      line = t("items.event.restored");
      break;
    case "claimed":
      line = detail.from
        ? t("items.event.claimedReplaced")
        : t("items.event.claimed");
      break;
    case "released":
      line = t("items.event.released");
      break;
    case "decided":
      line = t("items.event.decided", { decision: detail.decision ?? "" });
      break;
    case "rehomed":
      line = t("items.event.rehomed", {
        from:
          workspaceLabel(detail.from, workspaces, t, workspacesLoaded) ||
          t("loading"),
        to:
          workspaceLabel(detail.to, workspaces, t, workspacesLoaded) ||
          t("loading"),
      });
      break;
  }
  return (
    <li className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-line-soft py-2">
      <time
        className="flex-none text-xs text-ink-faint tabular-nums"
        dateTime={event.at}
        title={fullWhen(event.at)}
      >
        {shortWhen(event.at, language)}
      </time>
      <span className="flex-none text-xs text-ink-muted">
        {actor[event.actor]}
      </span>
      <p className="col-span-full min-w-0 text-sm text-ink wrap-anywhere">
        {line}
      </p>
    </li>
  );
}
