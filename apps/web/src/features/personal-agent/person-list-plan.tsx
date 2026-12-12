import { ToastFeedback } from "../../components/ui/toast";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentItemPlan,
  PersonalAgentListItem,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";
import { cancelPendingPersonalAgentOperation } from "../../api";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { Subheading } from "../../components/ui/subheading";
import { FieldHint, Checkbox, Textarea } from "../../components/ui/field";
import { SelectMenu } from "../../components/ui/select-menu";
import { issuesEnabled } from "../../lib/feature-flags";
import { navigateToChat, navigateToIssue } from "../../lib/in-app-navigation";
import { serverErrorText } from "../../lib/errors";
import { cn } from "../../lib/cn";
import { ButtonRow } from "../../components/ui/button-row";
import { FieldLabel } from "../../components/ui/form-field";

export function ItemPlan({
  assistantId,
  item,
  items,
  operations,
  onSave,
  onRefresh,
  meta,
  detailsOpen = false,
  itemChoice = false,
  insideDialog = false,
  detailsId,
  className,
}: {
  /** The row's own facts (a reminder, the task helping), first on its line. */
  meta?: ReactNode;
  /** Shows the plan's details and evidence; the row's menu toggles it. */
  detailsOpen?: boolean;
  /** The item API saves a choice of routing and dependencies. */
  itemChoice?: boolean;
  insideDialog?: boolean;
  detailsId?: string;
  /** Where the plan sits: the detail pane sets its own inset and alignment. */
  className?: string;
  assistantId?: string;
  item: PersonalAgentListItem;
  items: PersonalAgentListItem[];
  operations: PersonalAgentOperationSummary[];
  onSave?: (
    item: PersonalAgentListItem,
    plan: PersonalAgentItemPlan,
  ) => Promise<void>;
  onRefresh?: () => Promise<void>;
}) {
  const { t } = useTranslation("personalAgent");
  const [draft, setDraft] = useState<PersonalAgentItemPlan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const plan = item.plan;
  const runs = operations.filter((op) => op.itemId === item.id);
  const latest = runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  // A run whose result was checked: the item is done, or the plan records
  // evidence from the run's session observed after the run was dispatched.
  const latestChecked =
    latest?.status === "review" &&
    (item.status === "done" || runHasEvidence(latest, plan?.evidence));
  const refs = plan?.workRefs ?? [];
  // An entry with neither a summary nor a reference has nothing to show.
  const shownEvidence = (plan?.evidence ?? []).filter(
    (e) => e.summary?.trim() || e.ref?.trim(),
  );
  const dependencies = (plan?.dependencies ?? [])
    .map((id) => items.find((i) => i.id === id))
    .filter((i) => i !== undefined);
  // Only work handed to the assistant earns a line; "just noted" is the
  // default and says nothing.
  const executing = item.status === "open" && plan?.mode === "execute";
  const state = (value: string) =>
    [
      "pending",
      "waiting",
      "dispatching",
      "delivered",
      "unknown",
      "review",
      "failed",
      "cancelled",
    ].includes(value)
      ? t(`planning.operation.${value}` as never)
      : value;
  function operationReason(value: string) {
    const known = [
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
    ];
    const code = value.split(":")[0] ?? value;
    return known.includes(code)
      ? t(`planning.reasons.${code}` as never)
      : value;
  }
  async function save() {
    if (!draft || !onSave) return;
    setBusy(true);
    setError("");
    try {
      await onSave(item, draft);
      setDraft(undefined);
    } catch (e) {
      setError(serverErrorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={cn("grid min-w-0 gap-1 ps-6 wrap-anywhere", className)}>
      {meta || executing ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs leading-[1.45] text-ink-muted">
          {meta}
          {executing ? <span>{t("planning.execute")}</span> : null}
        </div>
      ) : null}
      <div
        className="grid min-w-0 gap-1 text-sm text-ink"
        data-plan-details=""
        hidden={!detailsOpen}
        id={detailsId}
      >
        {plan?.route ? (
          <>
            <p>{t("planning.route", { reason: plan.route.reason })}</p>
            {plan.route.needsClarification ? (
              <FieldHint>{t("planning.clarify")}</FieldHint>
            ) : null}
          </>
        ) : null}
        {dependencies.length ? (
          <ul>
            {dependencies.map((d) => (
              <li key={d.id}>
                {t(
                  d.status === "done"
                    ? "planning.dependencyDone"
                    : "planning.dependencyPending",
                  { task: d.text },
                )}
              </li>
            ))}
          </ul>
        ) : null}
        {refs.length ? (
          <ButtonRow>
            {refs.map((ref) =>
              ref.kind === "session" ? (
                <Button
                  key={ref.id}
                  size="sm"
                  onClick={() => navigateToChat(ref.id, ref.workspaceId)}
                >
                  {t(
                    ref.relation === "executing"
                      ? "planning.owner"
                      : "planning.reference",
                  )}
                </Button>
              ) : ref.kind === "issue" ? (
                issuesEnabled ? (
                  <Button
                    key={ref.id}
                    size="sm"
                    onClick={() => navigateToIssue(ref.id)}
                  >
                    {t("planning.issue")}
                  </Button>
                ) : null
              ) : (
                <FieldHint key={ref.id}>
                  {t("planning.service", { id: ref.id })}
                </FieldHint>
              ),
            )}
          </ButtonRow>
        ) : null}
        {latest ? (
          <div>
            <p>
              {t("planning.dispatchState", {
                state: latestChecked
                  ? t("planning.resultAvailable")
                  : state(latest.status),
              })}
            </p>
            {latest.reason &&
            !(
              latestChecked &&
              latest.reason === "execution_completed_requires_evidence"
            ) ? (
              <FieldHint>{operationReason(latest.reason)}</FieldHint>
            ) : null}
            {["failed", "unknown", "waiting", "cancelled"].includes(
              latest.status,
            ) ? (
              <FieldHint>
                {t(
                  latest.status === "unknown"
                    ? "planning.unknownHint"
                    : "planning.recoverHint",
                )}
              </FieldHint>
            ) : null}
            <ButtonRow>
              {["pending", "waiting"].includes(latest.status) &&
              !latest.sessionId ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError("");
                    void cancelPendingPersonalAgentOperation(
                      assistantId,
                      latest.id,
                      latest.revision,
                    )
                      .then(() => onRefresh?.())
                      .catch((e) => setError(serverErrorText(e)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("planning.cancelPending")}
                </Button>
              ) : null}
              {latest.sessionId ? (
                <Button
                  size="sm"
                  onClick={() =>
                    navigateToChat(latest.sessionId!, latest.workspaceId)
                  }
                >
                  {t("planning.inspectRun")}
                </Button>
              ) : null}
            </ButtonRow>
          </div>
        ) : null}
        {!itemChoice && (plan?.deliverables?.length ?? 0) > 0 ? (
          <div className="mt-2 grid gap-1">
            <Subheading as="h4" size="caption">
              {t("items.detail.deliverables")}
            </Subheading>
            <ul className="grid list-disc gap-1 ps-4.5">
              {plan!.deliverables!.map((deliverable) => (
                <li key={deliverable.id}>
                  <ClampedText clamp={3}>
                    {deliverable.text} · {deliverable.doneWhen}
                  </ClampedText>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {shownEvidence.length > 0 ? (
          <div className="mt-2 grid gap-1">
            <Subheading as="h4" size="caption">
              {t("planning.evidence")}
            </Subheading>
            <ul className="grid list-disc gap-1.5 ps-4.5">
              {shownEvidence.map((e, i) => (
                <li key={i}>
                  {e.summary ? (
                    <ClampedText clamp={3}>{e.summary}</ClampedText>
                  ) : null}
                  {e.kind === "session" ? (
                    <Button
                      size="sm"
                      onClick={() =>
                        navigateToChat(
                          e.ref.split("#")[0] ?? e.ref,
                          refs.find(
                            (ref) =>
                              ref.kind === "session" &&
                              ref.id === e.ref.split("#")[0],
                          )?.workspaceId ?? plan?.workspaceId,
                        )
                      }
                    >
                      {t("planning.inspectEvidence")}
                    </Button>
                  ) : e.kind === "issue" && issuesEnabled ? (
                    <Button size="sm" onClick={() => navigateToIssue(e.ref)}>
                      {t("planning.inspectEvidence")}
                    </Button>
                  ) : (
                    <FieldHint>{e.ref}</FieldHint>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : item.status !== "done" && latest?.status === "review" ? (
          <FieldHint>{t("planning.evidenceNeeded")}</FieldHint>
        ) : null}
        {error ? (
          <ToastFeedback tone="error" title={t("planning.saveFailed")}>
            {error}
          </ToastFeedback>
        ) : null}
        {draft ? (
          <form
            className="grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !busy) {
                setDraft(undefined);
                e.preventDefault();
              }
            }}
          >
            {!itemChoice ? (
              <>
                <SelectMenu
                  ariaLabel={t("planning.mode")}
                  insideDialog={insideDialog}
                  disabled={busy}
                  value={draft.mode}
                  options={[
                    { value: "record", label: t("planning.record") },
                    { value: "execute", label: t("planning.execute") },
                  ]}
                  onChange={(mode) => setDraft({ ...draft, mode })}
                />
                <FieldHint>{t("planning.modeHint")}</FieldHint>
                <label>
                  <FieldLabel as="span">{t("planning.nextLabel")}</FieldLabel>
                  <Textarea
                    value={draft.nextAction ?? ""}
                    disabled={busy}
                    maxLength={2000}
                    onChange={(e) =>
                      setDraft({ ...draft, nextAction: e.target.value })
                    }
                  />
                </label>
                <label>
                  <FieldLabel as="span">
                    {t("planning.waitingLabel")}
                  </FieldLabel>
                  <Textarea
                    value={draft.waitingFor ?? ""}
                    disabled={busy}
                    maxLength={1000}
                    onChange={(e) =>
                      setDraft({ ...draft, waitingFor: e.target.value })
                    }
                  />
                </label>
              </>
            ) : null}
            <fieldset className="min-w-0" disabled={busy}>
              <legend>{t("planning.dependencies")}</legend>
              {items
                .filter((i) => i.id !== item.id && i.status !== "dropped")
                .map((i) => (
                  <label
                    key={i.id}
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 pt-1"
                  >
                    <Checkbox
                      checked={draft.dependencies?.includes(i.id) ?? false}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          dependencies: e.target.checked
                            ? [...(draft.dependencies ?? []), i.id]
                            : (draft.dependencies ?? []).filter(
                                (id) => id !== i.id,
                              ),
                        })
                      }
                    />
                    <span>{i.text}</span>
                  </label>
                ))}
            </fieldset>
            <ButtonRow>
              <Button type="submit" size="sm" disabled={busy}>
                {t("planning.save")}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => setDraft(undefined)}
              >
                {t("planning.cancel")}
              </Button>
            </ButtonRow>
          </form>
        ) : onSave ? (
          <Button
            className="justify-self-start"
            onClick={() => {
              setError("");
              setDraft(
                plan
                  ? structuredClone(plan)
                  : { mode: "record", progress: "inbox" },
              );
            }}
            size="sm"
            variant="secondary"
          >
            {t("planning.edit")}
          </Button>
        ) : null}
      </div>
      {item.status === "done" &&
      latest &&
      ["pending", "waiting", "dispatching", "delivered", "unknown"].includes(
        latest.status,
      ) ? (
        <FieldHint role="status">{t("planning.executionStillOpen")}</FieldHint>
      ) : null}
      {item.status === "open" &&
      latest &&
      ["unknown", "failed", "waiting", "cancelled"].includes(latest.status) ? (
        <FieldHint role="status">
          {state(latest.status)}
          {latest.reason ? ` · ${operationReason(latest.reason)}` : ""}
        </FieldHint>
      ) : null}
      {item.status === "open" && plan?.route?.needsClarification ? (
        <FieldHint>{t("planning.clarify")}</FieldHint>
      ) : null}
    </div>
  );
}

/** Whether the plan records evidence from the run's session, observed after the run was dispatched. */
function runHasEvidence(
  run: PersonalAgentOperationSummary,
  evidence: PersonalAgentItemPlan["evidence"],
): boolean {
  if (!run.sessionId) return false;
  const dispatched = Date.parse(run.createdAt);
  return (evidence ?? []).some(
    (e) =>
      e.kind === "session" &&
      e.ref.split("#")[0] === run.sessionId &&
      Date.parse(e.observedAt) >= dispatched,
  );
}
