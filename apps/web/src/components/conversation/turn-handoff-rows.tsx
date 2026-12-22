import { ArrowRight, CornerDownRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { chatHref, itemHref } from "../../lib/in-app-navigation";
import { AppLink } from "../ui/app-link";
import { Button } from "../ui/button";
import { Disclosure, DisclosureSummary } from "../ui/disclosure";
import { Spinner } from "../ui/loading";
import { ProcessElapsed } from "./process-elapsed";
import type { TurnHandoffKind, TurnHandoffView } from "./turn-handoffs";

type Translate = ReturnType<typeof useTranslation<"conversation">>["t"];

/** A failed handoff in words, by the work it tried to hand over. */
function failureLabel(kind: TurnHandoffKind, t: Translate): string {
  switch (kind) {
    case "create_session":
      return t("handoff.createdFailed");
    case "send_message":
      return t("handoff.messagedFailed");
    case "dispatch_item":
      return t("handoff.dispatchedFailed");
    case "steer_item":
      return t("handoff.steeredFailed");
    case "tracked_item":
    case "helper_run":
      return t("handoff.item");
  }
}

/** A result status in words; one this build does not know shows nothing. */
function statusLabel(
  status: string | undefined,
  t: Translate,
): string | undefined {
  switch (status) {
    case "queued":
    case "pending":
    case "dispatching":
    case "running":
      return t("handoff.status.running");
    case "completed":
    case "delivered":
      return t("handoff.status.completed");
    case "done":
      return t("handoff.status.done");
    case "dropped":
      return t("handoff.status.dropped");
    case "asking":
      return t("handoff.status.asking");
    case "failed":
      return t("handoff.status.failed");
    case "canceled":
    case "cancelled":
      return t("handoff.status.canceled");
    default:
      return undefined;
  }
}

function deliveryLabel(
  delivery: TurnHandoffView["delivery"],
  t: Translate,
): string | undefined {
  switch (delivery) {
    case "interrupt":
      return t("handoff.delivery.interrupt");
    case "turn_end":
      return t("handoff.delivery.turnEnd");
    default:
      return undefined;
  }
}

/** A session title that opens the conversation in its own tab. */
function SessionLink({
  handoff,
  label,
  t,
}: {
  handoff: TurnHandoffView;
  label: string;
  t: Translate;
}) {
  if (!handoff.sessionId)
    return <span className="font-medium text-ink">{label}</span>;
  return (
    <Button asChild size="inline" variant="link">
      <a
        href={chatHref(handoff.sessionId, handoff.workspaceId)}
        rel="noreferrer"
        target="_blank"
        title={t("handoff.openSession", { title: label })}
      >
        {label}
      </a>
    </Button>
  );
}

/**
 * An item a message started (DEV-414): its model-written title on one line,
 * cut with an ellipsis, the whole title in the tooltip.
 */
function TrackedItemLink({ handoff }: { handoff: TurnHandoffView }) {
  const { t } = useTranslation("conversation");
  const label = handoff.itemTitle ?? t("handoff.item");
  return (
    <AppLink
      className="flex min-w-0 items-center gap-1 font-medium text-ink underline-offset-2 hover:text-brand hover:underline"
      href={itemHref(handoff.itemId!)}
      title={label}
    >
      <span className="min-w-0 truncate">{label}</span>
      <ArrowRight
        aria-hidden="true"
        className="flex-none text-ink-faint"
        size={12}
      />
    </AppLink>
  );
}

/**
 * What runs now (PA-40): a turning ring, what it is in a line (cut with an
 * ellipsis, whole in the tooltip; a link to the session when it opens one),
 * and how long it has run, ticking on the page's one clock.
 */
function RunningRow({
  href,
  running,
}: {
  href?: string;
  running: NonNullable<TurnHandoffView["running"]>;
}) {
  const label = href ? (
    <a
      className="min-w-0 truncate underline-offset-2 hover:text-brand hover:underline"
      href={href}
      rel="noreferrer"
      target="_blank"
      title={running.label}
    >
      {running.label}
    </a>
  ) : (
    <span className="min-w-0 truncate" title={running.label}>
      {running.label}
    </span>
  );
  return (
    <span
      className="flex min-w-0 items-center gap-1.5 text-ink-muted"
      data-running-row=""
    >
      <Spinner className="text-ink-faint" size={12} />
      {label}
      {running.since ? (
        <>
          <span aria-hidden="true" className="flex-none text-ink-faint">
            ·
          </span>
          <ProcessElapsed startedAt={running.since} />
        </>
      ) : null}
    </span>
  );
}

/**
 * The live card of an item a message started (PA-36): its activity in the
 * item's own words, the next step its conversation wrote, deliverables, what
 * waits on the person, and its conclusion once done. A projection of the
 * item's fields; it never asks a model.
 */
function TrackedItemCard({ handoff }: { handoff: TurnHandoffView }) {
  const { t } = useTranslation("conversation");
  const status = handoff.statusText ?? statusLabel(handoff.status, t);
  const facts = [
    handoff.itemDeliverables
      ? t("handoff.deliverables", handoff.itemDeliverables)
      : undefined,
  ].filter(Boolean);
  return (
    <span
      className="flex min-w-0 flex-1 flex-col gap-0.5"
      data-tracked-item-card={handoff.itemTier ?? ""}
    >
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="flex-none">{t("handoff.trackedItem")}</span>
        <TrackedItemLink handoff={handoff} />
        {status ? (
          <span
            className={cn(
              "flex-none",
              handoff.itemTier === "attention"
                ? "text-warning-text"
                : "text-ink-faint",
            )}
          >
            · {status}
          </span>
        ) : null}
        {handoff.itemWaiting ? (
          <span className="flex-none font-medium text-brand">
            · {t("handoff.waitingOnYou", { count: handoff.itemWaiting })}
          </span>
        ) : null}
        {facts.length ? (
          <span className="flex-none text-ink-faint">
            · {facts.join(" · ")}
          </span>
        ) : null}
      </span>
      {handoff.itemSummary ? (
        <span className="line-clamp-2 text-ink-faint wrap-anywhere">
          {handoff.itemSummary}
        </span>
      ) : handoff.itemProgress ? (
        <span
          className="line-clamp-2 text-ink-faint wrap-anywhere"
          title={handoff.itemProgress}
        >
          {t("handoff.next", { next: handoff.itemProgress })}
        </span>
      ) : null}
      {handoff.running ? <RunningRow running={handoff.running} /> : null}
      {handoff.itemPromise ? (
        <span className="text-ink-faint" data-item-promise="">
          {t("handoff.promise")}
        </span>
      ) : null}
    </span>
  );
}

/** More items than this from one message fold under one summary row. */
const trackedItemsShown = 2;

function HandoffRow({ handoff }: { handoff: TurnHandoffView }) {
  const { t } = useTranslation("conversation");
  const muted = Boolean(handoff.failed);
  if (muted) {
    return (
      <span className="min-w-0 text-ink-faint [overflow-wrap:anywhere]">
        {failureLabel(handoff.kind, t)}
        {handoff.failure ? (
          <>
            {t("handoff.reasonSeparator")}
            {handoff.failure}
          </>
        ) : null}
      </span>
    );
  }
  if (handoff.kind === "tracked_item" && handoff.itemId) {
    return <TrackedItemCard handoff={handoff} />;
  }
  if (handoff.kind === "helper_run" && handoff.running) {
    return (
      <RunningRow
        href={
          handoff.sessionId
            ? chatHref(handoff.sessionId, handoff.workspaceId)
            : undefined
        }
        running={handoff.running}
      />
    );
  }
  if (handoff.kind === "steer_item") {
    const label = handoff.itemTitle ?? handoff.title ?? t("handoff.item");
    const status = statusLabel(handoff.status, t);
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span>{t("handoff.steered")}</span>
        {handoff.itemId ? (
          <AppLink
            className="font-medium text-ink underline-offset-2 hover:text-brand hover:underline"
            href={itemHref(handoff.itemId)}
            title={t("handoff.openItem", { title: label })}
          >
            {label}
          </AppLink>
        ) : (
          <span className="font-medium text-ink">{label}</span>
        )}
        {status ? <span className="text-ink-faint">· {status}</span> : null}
      </span>
    );
  }
  if (handoff.kind === "dispatch_item") {
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span>{t("handoff.dispatched")}</span>
        {handoff.workspace ? (
          <span className="text-ink-faint">{handoff.workspace}</span>
        ) : null}
        {handoff.itemTitle ? (
          <>
            <span className="text-ink-faint">{t("handoff.itemSeparator")}</span>
            <SessionLink handoff={handoff} label={handoff.itemTitle} t={t} />
          </>
        ) : null}
      </span>
    );
  }
  const created = handoff.kind === "create_session";
  const title =
    handoff.title ??
    (created ? t("handoff.newSession") : t("handoff.anotherSession"));
  const status = created ? statusLabel(handoff.status, t) : undefined;
  const delivery = deliveryLabel(handoff.delivery, t);
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
      <span>{t(created ? "handoff.created" : "handoff.messaged")}</span>
      <SessionLink handoff={handoff} label={title} t={t} />
      {handoff.workspace ? (
        <span className="text-ink-faint">· {handoff.workspace}</span>
      ) : null}
      {delivery ? <span className="text-ink-faint">· {delivery}</span> : null}
      {status ? <span className="text-ink-faint">· {status}</span> : null}
    </span>
  );
}

/**
 * A turn's handoffs, under its answer and outside the collapsed process
 * group: compact rows, one per session or workspace it handed work to
 * (DEV-250). Several handoffs are several rows; none, no row.
 */
export function TurnHandoffRows({
  className,
  handoffs,
}: {
  className?: string;
  handoffs?: TurnHandoffView[];
}) {
  const { t } = useTranslation("conversation");
  if (!handoffs?.length) return null;
  const tracked = handoffs.filter(
    (handoff) => handoff.kind === "tracked_item" && handoff.itemId,
  );
  const folded = tracked.length > trackedItemsShown;
  const rows = folded
    ? handoffs.filter((handoff) => !tracked.includes(handoff))
    : handoffs;
  return (
    <div
      className={cn("mt-2 grid min-w-0 gap-1", className)}
      data-handoff-rows=""
    >
      {rows.map((handoff) => (
        <HandoffLine key={handoff.id} kind={handoff.kind}>
          <HandoffRow handoff={handoff} />
        </HandoffLine>
      ))}
      {folded ? (
        <HandoffLine kind="tracked_item">
          {/* A block, not the default grid: a grid's min-content would take
              the one-line titles' full width and push past the bubble. */}
          <Disclosure className="block min-w-0 flex-1 text-ink-muted">
            <DisclosureSummary className="text-ink-muted">
              {t("handoff.trackedItems", { count: tracked.length })}
            </DisclosureSummary>
            <div className="mt-1 flex min-w-0 flex-col gap-1">
              {tracked.map((handoff) => (
                <TrackedItemLink handoff={handoff} key={handoff.id} />
              ))}
            </div>
          </Disclosure>
        </HandoffLine>
      ) : null}
    </div>
  );
}

function HandoffLine({
  children,
  kind,
}: {
  children: ReactNode;
  kind: TurnHandoffKind;
}) {
  return (
    <div
      className="flex min-w-0 items-start gap-1.5 text-xs leading-[1.5] text-ink-muted"
      data-handoff-kind={kind}
    >
      <CornerDownRight
        aria-hidden="true"
        className="mt-[3px] flex-none text-ink-faint"
        size={12}
      />
      {children}
    </div>
  );
}
