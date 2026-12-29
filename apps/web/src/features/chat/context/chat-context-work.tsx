import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  hasFutureScheduledWork,
  type SessionWork,
  type WorkAction,
} from "@bd777/foundry-protocol";
import { WorkspaceServicesDialog } from "../../../components/workspace/workspace-services";
import {
  isNativeRuntime,
  runtimeDescriptor,
} from "../../../components/agent-runtime/runtime-registry";
import { RowMenu } from "../../../components/ui/row-menu";
import { WorkStatusIcon } from "../../../components/work/work-status-icon";
import { chatHref, navigateToChat } from "../../../lib/in-app-navigation";
import { Button } from "../../../components/ui/button";
import { Alert } from "../../../components/ui/alert";
import { childSessionOf } from "./child-chats";
import type { SessionWorkController } from "./use-session-work";
import {
  FinishedFold,
  useRevealedRow,
} from "../../../components/finished-fold";
import {
  ContextHeading,
  ContextSection,
} from "../../../components/ui/context-card";
import { cn } from "../../../lib/cn";
import {
  needsConfirmation,
  isFinishedWork,
  workActions,
  isSidebarWork,
} from "./chat-work-state";

const workOpen =
  "min-h-[38px] min-w-0 flex-1 justify-start rounded-xs px-0 py-[5px] text-left";
const workNote = "mt-0.5 mb-1.5 ml-7 text-xs wrap-anywhere text-ink-muted";

function WorkRow({
  item,
  controller,
  canControl,
  onInspect,
  rowRef,
  selected,
}: {
  item: SessionWork;
  controller: SessionWorkController;
  canControl: boolean;
  onInspect?: (item: SessionWork) => (() => void) | undefined;
  rowRef?: (element: HTMLElement | null) => void;
  selected?: boolean;
}) {
  const { t, i18n } = useTranslation("chat");
  const [expanded, setExpanded] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);
  const pending = needsConfirmation(item);
  const childSession =
    item.kind === "agent" && item.source === "foundry" && item.sourceId;
  const unassigned = item.management === "observed" && !item.native;
  const waitingAgain =
    hasFutureScheduledWork(item) &&
    ["completed", "failed", "stopped"].includes(item.observation.status);
  const observedStatus =
    item.observation.status === "unknown" && item.observation.endedAt
      ? "stopped"
      : item.observation.status;
  const status = unassigned
    ? "unknown"
    : pending
      ? "pending"
      : item.management === "managed" && item.desiredState === "paused"
        ? "paused"
        : item.management === "managed" && item.desiredState === "stopped"
          ? "stopped"
          : waitingAgain
            ? "idle"
            : observedStatus;
  const statusLabel = unassigned
    ? t("work.unassignedStatus")
    : status === "pending"
      ? t("work.pending")
      : status === "paused"
        ? t("work.paused")
        : waitingAgain
          ? `${t("work.status.idle")} · ${t(`work.runStatus.${item.observation.status as "completed" | "failed" | "stopped"}`)}`
          : t(`work.status.${observedStatus}`);
  const scheduler = controller.list?.coverage.scheduler;
  const error =
    item.observation.error &&
    item.observation.error === controller.list?.coverage.schedulerError &&
    (scheduler === "not_observed" || scheduler === "stale")
      ? t(
          scheduler === "stale"
            ? "work.schedulerStale"
            : "work.schedulerMissing",
        )
      : item.observation.error;
  const inspect = onInspect?.(item);
  const sharedCount =
    item.sharedSessionCount ?? item.relatedSessionIds?.length ?? 0;
  const shared = sharedCount > 0;
  const actions = canControl ? workActions(item) : [];
  if (
    canControl &&
    controller.sessionId &&
    item.relatedSessionIds?.includes(controller.sessionId)
  )
    actions.push("unlink");
  const label = (action: WorkAction) =>
    (action === "resume" && item.kind === "process" && isFinishedWork(item)) ||
    (action === "run" && isFinishedWork(item))
      ? t("work.restart")
      : action === "pause" && item.kind === "process"
        ? t("work.suspend")
        : action === "adopt" && item.source === "launchd"
          ? t("work.adoptStop")
          : t(`work.action.${action}`);
  const coverageLabel = (value: string) => {
    const states = [
      "unverified",
      "observed",
      "partial",
      "managed_and_native",
      "managed_native_and_attributed",
    ] as const;
    const state = states.find((state) => state === value) || "not_observed";
    return t(`work.coverageState.${state}`);
  };
  const kindLabel =
    item.kind === "agent"
      ? t(childSession ? "work.childSession" : "work.nativeAgent")
      : t(
          item.kind === "process" && item.source === "foundry"
            ? "work.service"
            : `work.kind.${item.kind}`,
        );
  const sourceName = isNativeRuntime(item.source)
    ? runtimeDescriptor(item.source).label
    : t(`work.source.${item.source}`);
  const sourceLabel = childSession
    ? t("work.childSessionSource")
    : item.native
      ? t("work.nativeSource", { source: sourceName })
      : item.source === "claude" && item.kind === "schedule"
        ? t("work.migratedSchedule")
        : item.source === "foundry" && item.kind === "process"
          ? t("work.serviceSource")
          : sourceName;
  const rowCopy = (
    <span className="grid w-full min-w-0 gap-0.5">
      <strong className="truncate text-sm leading-[1.3] font-semibold text-ink">
        {item.title}
      </strong>{" "}
      <span className="flex min-w-0 items-center gap-1 text-2xs leading-[1.3] font-medium text-ink-faint">
        {sourceLabel}
        {!childSession ? (
          expanded ? (
            <ChevronDown aria-hidden="true" size={12} />
          ) : (
            <ChevronRight aria-hidden="true" size={12} />
          )
        ) : null}
      </span>
    </span>
  );
  const at = (value: string) =>
    new Date(value).toLocaleString(i18n.language, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  return (
    <div className="min-w-0 py-0.5" data-work-id={item.id}>
      <div
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-sm pe-2 hover:bg-control-ghost-hover",
          // The selection fill, as ContextRow's: a revealed row stays apart from a hovered one.
          selected && "bg-selection hover:bg-selection",
        )}
        data-selected={selected ? "true" : undefined}
      >
        <WorkStatusIcon
          kind={item.kind}
          status={status}
          label={`${kindLabel} · ${statusLabel}`}
        />
        {childSession ? (
          <Button asChild variant="bare" className={workOpen}>
            <a
              ref={rowRef}
              title={item.title}
              href={chatHref(childSession, item.workspaceId)}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                navigateToChat(childSession, item.workspaceId);
              }}
            >
              {rowCopy}
            </a>
          </Button>
        ) : (
          <Button
            ref={rowRef}
            variant="bare"
            className={workOpen}
            title={item.title}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {rowCopy}
          </Button>
        )}
        <RowMenu
          label={t("work.actionsFor", { title: item.title })}
          disabled={Boolean(controller.busy)}
          items={actions.map((action) => ({
            key: action,
            label: label(action),
            onSelect: () => void controller.control(action, item),
            ...(shared && ["stop", "pause", "resume"].includes(action)
              ? {
                  confirm: {
                    title: t("work.sharedActionTitle", {
                      action: label(action),
                    }),
                    body: t("work.sharedActionBody", {
                      count: sharedCount + 1,
                    }),
                    action: label(action),
                  },
                }
              : {}),
          }))}
        />
      </div>
      {item.kind === "process" && item.source === "foundry" ? (
        <Button
          size="sm"
          variant="link"
          className="ml-7"
          onClick={() => setServicesOpen(true)}
        >
          {t("work.manageWorkspaceService")}
        </Button>
      ) : null}
      {servicesOpen ? (
        <WorkspaceServicesDialog
          workspaceId={item.workspaceId}
          canControl={canControl}
          onClose={() => setServicesOpen(false)}
        />
      ) : null}
      {shared ? (
        <p className={workNote}>
          {t("work.sharedService", { count: sharedCount + 1 })}{" "}
          <Button
            size="inline"
            variant="link"
            onClick={() => navigateToChat(item.sessionId, item.workspaceId)}
          >
            {t("work.serviceOwner")}
          </Button>
        </p>
      ) : null}
      {item.observation.nextFireAt && item.desiredState === "enabled" ? (
        <p className={workNote}>
          {t("work.next", { time: at(item.observation.nextFireAt) })}
        </p>
      ) : null}
      {item.desiredState === "paused" &&
      item.observation.status === "running" ? (
        <p className={workNote}>{t("work.currentContinues")}</p>
      ) : null}
      {unassigned ? <p className={workNote}>{t("work.unattributed")}</p> : null}
      {controller.busy === item.id ? (
        <p className={workNote} role="status">
          {t("work.applying")}
        </p>
      ) : null}
      {error ? (
        <Alert
          className="mb-1.5 ml-7 w-auto"
          size="compact"
          title={error}
          tone="error"
        />
      ) : null}
      {expanded && inspect ? (
        <Button size="sm" variant="link" className="ml-7" onClick={inspect}>
          {t("work.inspect")}
        </Button>
      ) : null}
      {expanded ? (
        <dl className="mt-2 mb-2.5 ml-7 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:wrap-anywhere [&_dt]:text-ink-muted [&_pre]:wrap-anywhere [&_pre]:whitespace-pre-wrap">
          <dt>{t("work.taskTitle")}</dt>
          <dd>{item.title}</dd>
          <dt>{t("work.created")}</dt>
          <dd>{at(item.createdAt)}</dd>
          <dt>{t("work.observed")}</dt>
          <dd>{at(item.observation.at)}</dd>
          <dt>{t("work.actual")}</dt>
          <dd>{t(`work.status.${observedStatus}`)}</dd>
          {item.kind === "schedule" ? (
            <>
              <dt>{t("work.schedule")}</dt>
              <dd>
                {item.spec.schedule || (item.spec.at ? at(item.spec.at) : "—")}
                {item.spec.timeZone ? ` · ${item.spec.timeZone}` : ""}
              </dd>
            </>
          ) : null}
          {item.spec.prompt ? (
            <>
              <dt>{t("work.prompt")}</dt>
              <dd>
                <pre>{item.spec.prompt}</pre>
              </dd>
            </>
          ) : null}
          <dt>{t("work.discovery")}</dt>
          <dd>
            {t("work.coverage", {
              schedules: coverageLabel(
                controller.list?.coverage.hostSchedules || "not_observed",
              ),
              processes: coverageLabel(
                controller.list?.coverage.processes || "not_observed",
              ),
            })}
          </dd>
          {item.native ? (
            <>
              <dt>{t("work.nativeVersion")}</dt>
              <dd>
                {isNativeRuntime(item.native.runtime)
                  ? runtimeDescriptor(item.native.runtime).label
                  : item.native.runtime}
                {item.native.version && item.native.version !== "unknown"
                  ? ` ${item.native.version}`
                  : ""}
              </dd>
              <dt>{t("work.nativeDiscovery")}</dt>
              <dd>{item.native.discovery}</dd>
              {item.native.lastRun ? (
                <>
                  <dt>{t("work.nativeRun")}</dt>
                  <dd>
                    {t(`work.status.${item.native.lastRun.status}`)} ·{" "}
                    {at(item.native.lastRun.startedAt)}
                    {item.native.lastRun.endedAt
                      ? ` → ${at(item.native.lastRun.endedAt)}`
                      : ""}
                  </dd>
                </>
              ) : null}
              <dt>{t("work.nativeControls")}</dt>
              <dd>
                {(["stop", "pause", "resume"] as const)
                  .map(
                    (action) =>
                      `${t(`work.action.${action}`)}: ${t(`work.capability.${item.native!.controls[action]}`)}`,
                  )
                  .join(" · ")}
              </dd>
              <dt>{t("work.nativeIdentity")}</dt>
              <dd>
                <code>{item.native.taskId}</code>
              </dd>
            </>
          ) : null}
          {item.relatedSessionIds?.length ? (
            <>
              <dt>{t("work.relatedSessions")}</dt>
              <dd className="flex flex-wrap gap-x-3">
                {(
                  item.relatedSessions ??
                  item.relatedSessionIds.map((id) => ({
                    id,
                    title: id,
                    workspaceId: "",
                  }))
                ).map((ref) => (
                  <Button
                    key={ref.id}
                    size="sm"
                    variant="link"
                    onClick={() =>
                      navigateToChat(ref.id, ref.workspaceId || undefined)
                    }
                  >
                    {ref.title}
                  </Button>
                ))}
              </dd>
            </>
          ) : null}
          <dt>{t("work.identity")}</dt>
          <dd>
            <code>{item.id}</code>
          </dd>
        </dl>
      ) : null}
    </div>
  );
}
export function WorkInventoryError({
  controller,
  canControl,
}: {
  controller: SessionWorkController;
  canControl: boolean;
}) {
  const { t } = useTranslation("chat");
  const retryControl = Boolean(controller.controlError && canControl);
  return (
    <Alert
      actions={
        <Button
          disabled={Boolean(controller.busy)}
          onClick={() =>
            void (retryControl
              ? controller.retryControl()
              : controller.refresh())
          }
          size="sm"
        >
          {t(retryControl ? "work.retryControl" : "work.refresh")}
        </Button>
      }
      tone="error"
      title={t(
        controller.controlError ? "work.controlFailed" : "work.loadFailed",
      )}
    >
      {controller.error}
    </Alert>
  );
}

function WorkInventoryRetrying() {
  const { t } = useTranslation("chat");
  return (
    <Alert tone="info" size="compact" title={t("work.retryingTitle")}>
      {t("work.retrying")}
    </Alert>
  );
}

type WorkSectionProps = {
  controller: SessionWorkController;
  canControl: boolean;
  onInspect?: (item: SessionWork) => (() => void) | undefined;
  reveal?: { ids: string[] };
  /** Child sessions have their own section: they are not listed here. */
  childSessionsApart?: boolean;
};

/** One kind's rows and whether its section shows an error or a retry. */
function workKindState(
  controller: SessionWorkController,
  kind: "schedule" | "agent",
  childSessionsApart = false,
) {
  const items = (controller.list?.items ?? []).filter(
    (item) =>
      isSidebarWork(item) &&
      item.kind === kind &&
      !(childSessionsApart && childSessionOf(item)),
  );
  const ids = new Set(items.map((item) => item.id));
  const error = controller.controlError
    ? ids.has(controller.controlTargetId ?? "")
    : kind === "schedule" && Boolean(controller.error);
  const retrying = kind === "schedule" && controller.retrying && !error;
  return { items, ids, error, retrying };
}

/** Whether `SessionWorkSection` draws anything for this controller. */
export function hasSessionWork(
  controller: SessionWorkController,
  childSessionsApart?: boolean,
): boolean {
  if (!controller.list)
    return Boolean(controller.error) || Boolean(controller.retrying);
  return (["schedule", "agent"] as const).some((kind) => {
    const { items, error, retrying } = workKindState(
      controller,
      kind,
      childSessionsApart,
    );
    return items.length > 0 || error || retrying;
  });
}

function WorkKindSection({
  kind,
  controller,
  canControl,
  onInspect,
  reveal,
  childSessionsApart,
}: WorkSectionProps & {
  kind: "schedule" | "agent";
}) {
  const { t } = useTranslation("chat");
  const list = controller.list!;
  const { items, ids, error, retrying } = workKindState(
    controller,
    kind,
    childSessionsApart,
  );
  const rowRef = useRevealedRow(reveal);
  if (!items.length && !error && !retrying) return null;
  const ended = items.filter(isFinishedWork);
  const current = items.filter((item) => !isFinishedWork(item));
  const revealed = new Set(reveal?.ids ?? []);
  const revealedEnded = ended.filter((item) => revealed.has(item.id));
  const foldedEnded = ended.filter((item) => !revealed.has(item.id));
  const unassigned = current.filter(
    (item) => item.management === "observed" && !item.native,
  );
  // Global receipts may contain hidden processes. Only project receipts whose
  // complete target set belongs to this section; never change the inventory.
  const lastOperation = list.operations?.find(
    (op) => op.items.length > 0 && op.items.every((item) => ids.has(item.id)),
  );
  const unresolved = lastOperation && lastOperation.state !== "verified";
  const pending = items.filter(needsConfirmation).length;
  const title = t(kind === "schedule" ? "work.title" : "work.agentsTitle");
  const row = (item: SessionWork) => (
    <WorkRow
      key={item.id}
      item={item}
      controller={controller}
      canControl={canControl}
      onInspect={onInspect}
      rowRef={rowRef(item.id)}
      selected={revealed.has(item.id)}
    />
  );
  return (
    <ContextSection
      className="flex flex-col gap-2 py-4"
      aria-label={title}
      data-work-kind={kind}
    >
      <div className="flex items-center justify-between gap-2">
        <ContextHeading className="mb-0">{title}</ContextHeading>
      </div>
      {unresolved ? (
        <Alert
          size="compact"
          title={t("work.receipt", {
            state: t(`work.receiptState.${lastOperation.state}`),
          })}
        />
      ) : null}
      {list.barrier && current.some((item) => item.management === "managed") ? (
        <Alert size="compact" title={t("work.barrier")} tone="warning" />
      ) : null}
      {pending ? (
        <Alert
          size="compact"
          title={t("work.pendingCount", { count: pending })}
        />
      ) : null}
      {error ? (
        <WorkInventoryError controller={controller} canControl={canControl} />
      ) : null}
      {retrying ? <WorkInventoryRetrying /> : null}
      {current.filter((item) => !unassigned.includes(item)).map(row)}
      {unassigned.length ? (
        <div>
          <h4 className="mb-[3px] text-xs text-ink-muted">
            {t("work.unassigned", { count: unassigned.length })}
          </h4>
          {unassigned.map(row)}
        </div>
      ) : null}
      {revealedEnded.map(row)}
      {foldedEnded.length ? (
        <FinishedFold
          appearance="plain"
          label={t(
            kind === "schedule" ? "work.timerHistory" : "work.agentHistory",
            { count: foldedEnded.length },
          )}
          memoryKey={`${controller.sessionId || items[0]?.threadId || "work"}:${kind}-history`}
        >
          {foldedEnded.map(row)}
        </FinishedFold>
      ) : null}
    </ContextSection>
  );
}

/** Timers and agents have independent histories; commands/services stay elsewhere. */
export function SessionWorkSection(props: WorkSectionProps) {
  if (!props.controller.list)
    return props.controller.error ? (
      <ContextSection>
        <WorkInventoryError
          controller={props.controller}
          canControl={props.canControl}
        />
      </ContextSection>
    ) : props.controller.retrying ? (
      <ContextSection>
        <WorkInventoryRetrying />
      </ContextSection>
    ) : null;
  return (
    <>
      <WorkKindSection {...props} kind="schedule" />
      <WorkKindSection {...props} kind="agent" />
    </>
  );
}
