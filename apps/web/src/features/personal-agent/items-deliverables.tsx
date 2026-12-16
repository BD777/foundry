import { ArrowDown, ArrowUp, CircleMinus, Plus, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
  PersonalAgentItemDeliverableActionInput,
  PersonalAgentItemPlan,
  PersonalAgentItemPlanChoice,
} from "@bd777/foundry-protocol";
import type { DeliverableAction } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import type { RowMenuItem } from "../../components/ui/row-menu";
import { serverErrorText } from "../../lib/errors";
import {
  DeliverableCard,
  DeliverablePencil,
  deliverableCardClass,
} from "./item-deliverable-card";
import {
  DeliverableEditor,
  DeliverableField,
  DeliverableForm,
  DeliverableRejection,
} from "./item-deliverable-editor";
import type { OpenTrackedChat } from "./item-deliverable-presentation";
import { awaitsAcceptance } from "./items-model";
import type { DeliverableChange } from "./item-deliverable-changes";

const newDeliverable: PersonalAgentItemDeliverable = {
  id: "",
  text: "",
  doneWhen: "",
  state: "planned",
};

type Interaction =
  { kind: "outcome" | "add" } | { kind: "edit" | "reject"; id: string };

/** The newer of two copies of one item. */
function newest(a: PersonalAgentItem, b?: PersonalAgentItem) {
  return b && b.id === a.id && b.revision > a.revision ? b : a;
}

/**
 * The item's deliverables. Each change is saved at once and shown before the
 * server answers; the changes then go to the item conversation as one
 * message: onChange reports each saved change to the pane, which holds
 * them (useDeliverableChanges); onEditing says when an editor is open.
 */
export function ItemDeliverables({
  item: current,
  onChange,
  onEditing,
  onSave,
  onReview,
  onOpenTrackedChat,
}: {
  item: PersonalAgentItem;
  onChange: (change: DeliverableChange) => void;
  onEditing: (editing: boolean) => void;
  onSave: (
    target: PersonalAgentItem,
    choice: Pick<PersonalAgentItemPlanChoice, "deliverables" | "outcome">,
  ) => Promise<PersonalAgentItem>;
  onReview: (
    target: PersonalAgentItem,
    action: DeliverableAction,
    input: Omit<PersonalAgentItemDeliverableActionInput, "revision">,
  ) => Promise<PersonalAgentItem>;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const [active, setActive] = useState<{
    interaction: Interaction;
    base: PersonalAgentItem;
  }>();
  const [saved, setSaved] = useState<PersonalAgentItem>();
  const [optimistic, setOptimistic] = useState<PersonalAgentItem>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [error, setError] = useState("");
  const opener = useRef<HTMLElement>(null);
  const returnFocus = useRef(false);
  const item = optimistic ?? newest(current, saved);
  const deliverables = (active?.base ?? item).plan?.deliverables ?? [];
  const editable = item.status === "open" && !item.archivedAt;
  const awaiting = deliverables.filter(awaitsAcceptance).length;
  const disabled = busy || !!active;
  const editing = !!active;
  useEffect(() => onEditing(editing), [editing, onEditing]);

  useLayoutEffect(() => {
    if (!active && !busy && returnFocus.current) {
      returnFocus.current = false;
      if (opener.current?.isConnected) opener.current.focus();
      opener.current = null;
    }
  }, [active, busy]);

  const start = (interaction: Interaction, trigger: HTMLButtonElement) => {
    opener.current = trigger;
    setError("");
    setActive({ interaction, base: item });
  };
  const close = () => {
    returnFocus.current = true;
    setActive(undefined);
    setError("");
  };
  /**
   * Shows the change at once and saves it. The page refreshes in the
   * background (onSave); a refusal puts the saved state back.
   */
  const run = async (
    write: () => Promise<PersonalAgentItem>,
    options: {
      preview?: PersonalAgentItem;
      onSuccess?: () => void;
      changes?: (savedItem: PersonalAgentItem) => DeliverableChange[];
    } = {},
  ) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    if (options.preview) {
      setOptimistic(options.preview);
      options.onSuccess?.();
    }
    try {
      const result = await write();
      setSaved(result);
      if (!options.preview) options.onSuccess?.();
      for (const change of options.changes?.(result) ?? []) onChange(change);
    } catch (reason) {
      setError(serverErrorText(reason));
    } finally {
      setOptimistic(undefined);
      setBusy(false);
      running.current = false;
    }
  };
  /** The item as it reads once a plan change is saved; none without a plan. */
  const withPlan = (
    base: PersonalAgentItem,
    patch: Pick<PersonalAgentItemPlan, "deliverables" | "outcome">,
  ): PersonalAgentItem | undefined =>
    base.plan ? { ...base, plan: { ...base.plan, ...patch } } : undefined;
  const updateRows = (
    base: PersonalAgentItem,
    rows: PersonalAgentItemDeliverable[],
    describe: (
      savedRows: PersonalAgentItemDeliverable[],
    ) => DeliverableChange[],
    onSuccess?: () => void,
  ) =>
    void run(() => onSave(base, { deliverables: rows }), {
      preview: withPlan(base, { deliverables: rows }),
      onSuccess,
      changes: (result) => describe(result.plan?.deliverables ?? []),
    });
  const saveRow = (value: PersonalAgentItemDeliverable) => {
    if (!active) return;
    const base = active.base;
    const rows = base.plan?.deliverables ?? [];
    const before = rows.find((row) => row.id === value.id);
    const next = before
      ? rows.map((row) => (row.id === value.id ? value : row))
      : [...rows, value];
    updateRows(
      base,
      next,
      (savedRows) => {
        if (before) return [{ kind: "edited", before, after: value }];
        const added = savedRows.find(
          (row) => !rows.some((old) => old.id === row.id),
        );
        return [{ kind: "added", value: added ?? value }];
      },
      close,
    );
  };
  const accept = (deliverableId: string, unchecked?: boolean) =>
    void run(() =>
      onReview(
        item,
        "accept",
        unchecked ? { deliverableId, unchecked } : { deliverableId },
      ),
    );
  const move = (index: number, offset: number) => {
    const rows = [...deliverables];
    const target = index + offset;
    [rows[index], rows[target]] = [rows[target]!, rows[index]!];
    updateRows(item, rows, () => []);
  };
  const editorActions = { busy, error, onCancel: close };
  const interaction = active?.interaction;
  const editedId = interaction?.kind === "edit" ? interaction.id : undefined;
  const rejectedId =
    interaction?.kind === "reject" ? interaction.id : undefined;

  return (
    <section aria-busy={busy} className="grid min-w-0 gap-3">
      {!item.archivedAt && (awaiting || editable) ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {awaiting ? (
            <p className="mr-auto text-xs text-ink-muted">
              {t("items.deliverables.acceptanceCount", { count: awaiting })}
            </p>
          ) : null}
          {editable ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled || deliverables.length >= 12}
              onClick={(event) => start({ kind: "add" }, event.currentTarget)}
            >
              <Plus size={14} aria-hidden="true" />
              {t("items.deliverables.add")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {error && !active ? (
        <Alert tone="error" title={t("items.detail.actionFailed")}>
          {error}
        </Alert>
      ) : null}
      {item.plan?.outcome || editable ? (
        <section
          aria-label={t("items.deliverables.outcome")}
          className={deliverableCardClass}
        >
          <div hidden={interaction?.kind === "outcome"}>
            <div className="flex min-w-0 items-start gap-2">
              <div className="grid min-w-0 flex-1 gap-1">
                <h3 className="text-xs font-semibold text-ink-muted">
                  {t("items.deliverables.outcome")}
                </h3>
                <p className="text-sm whitespace-pre-wrap wrap-anywhere">
                  {item.plan?.outcome || t("items.deliverables.outcomeEmpty")}
                </p>
              </div>
              {editable ? (
                <DeliverablePencil
                  label={t("items.deliverables.editOutcome")}
                  disabled={disabled}
                  onClick={(event) =>
                    start({ kind: "outcome" }, event.currentTarget)
                  }
                />
              ) : null}
            </div>
          </div>
          {active && interaction?.kind === "outcome" ? (
            <OutcomeEditor
              {...editorActions}
              initial={active.base.plan?.outcome ?? ""}
              onSave={(outcome) =>
                void run(() => onSave(active.base, { outcome }), {
                  preview: withPlan(active.base, { outcome }),
                  onSuccess: close,
                  changes: () =>
                    outcome === (active.base.plan?.outcome ?? "")
                      ? []
                      : [{ kind: "outcome", outcome }],
                })
              }
            />
          ) : null}
        </section>
      ) : null}
      {deliverables.length || interaction?.kind === "add" ? (
        <ol className="grid min-w-0 gap-3">
          {deliverables.map((value, index) => {
            const menu: RowMenuItem[] = [
              {
                key: "up",
                label: t("items.deliverables.up"),
                icon: <ArrowUp size={15} aria-hidden="true" />,
                disabled: index === 0,
                onSelect: () => move(index, -1),
              },
              {
                key: "down",
                label: t("items.deliverables.down"),
                icon: <ArrowDown size={15} aria-hidden="true" />,
                disabled: index === deliverables.length - 1,
                onSelect: () => move(index, 1),
              },
              {
                key: "drop",
                label: t("items.deliverables.drop"),
                icon: <CircleMinus size={15} aria-hidden="true" />,
                disabled: value.state === "dropped",
                onSelect: () => {
                  const after = { ...value, state: "dropped" as const };
                  updateRows(
                    item,
                    deliverables.map((row) =>
                      row.id === value.id ? after : row,
                    ),
                    () => [{ kind: "edited", before: value, after }],
                  );
                },
              },
              {
                key: "delete",
                label: t("items.deliverables.remove"),
                icon: <Trash2 size={15} aria-hidden="true" />,
                tone: "danger",
                onSelect: () =>
                  updateRows(
                    item,
                    deliverables.filter((row) => row.id !== value.id),
                    () => [{ kind: "removed", value }],
                  ),
              },
            ];
            return (
              <li key={value.id} className="min-w-0">
                <div hidden={editedId === value.id}>
                  <DeliverableCard
                    item={item}
                    value={value}
                    disabled={disabled}
                    menu={menu}
                    onEdit={
                      editable
                        ? (event) =>
                            start(
                              { kind: "edit", id: value.id },
                              event.currentTarget,
                            )
                        : undefined
                    }
                    onAccept={() => accept(value.id)}
                    onAcceptUnchecked={() => accept(value.id, true)}
                    onReject={(event) =>
                      start(
                        { kind: "reject", id: value.id },
                        event.currentTarget,
                      )
                    }
                    rejectionForm={
                      active && rejectedId === value.id ? (
                        <DeliverableRejection
                          {...editorActions}
                          onReject={(text) => {
                            const card =
                              opener.current?.closest("article") ?? null;
                            void run(
                              () =>
                                onReview(active.base, "reject", {
                                  deliverableId: value.id,
                                  text,
                                }),
                              {
                                onSuccess: () => {
                                  opener.current = card;
                                  close();
                                },
                                changes: () => [
                                  { kind: "rejected", value, reason: text },
                                ],
                              },
                            );
                          }}
                        />
                      ) : undefined
                    }
                    onOpenTrackedChat={onOpenTrackedChat}
                  />
                </div>
                {editedId === value.id ? (
                  <div className={deliverableCardClass}>
                    <DeliverableEditor
                      {...editorActions}
                      value={value}
                      onSave={saveRow}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
          {interaction?.kind === "add" ? (
            <li className={deliverableCardClass}>
              <DeliverableEditor
                {...editorActions}
                value={newDeliverable}
                onSave={saveRow}
              />
            </li>
          ) : null}
        </ol>
      ) : (
        <p className="text-sm text-ink-muted">
          {t("items.deliverables.empty")}
        </p>
      )}
    </section>
  );
}

function OutcomeEditor({
  initial,
  onSave,
  ...actions
}: {
  initial: string;
  onSave: (value: string) => void;
  busy: boolean;
  error: string;
  onCancel: () => void;
}) {
  const { t } = useTranslation("personalAgent");
  const [outcome, setOutcome] = useState(initial);
  return (
    <DeliverableForm
      {...actions}
      label={t("items.deliverables.editOutcome")}
      onSubmit={() => onSave(outcome.trim())}
    >
      <DeliverableField
        autoFocus
        label={t("items.deliverables.outcome")}
        maxLength={200}
        readOnly={actions.busy}
        value={outcome}
        onChange={(event) => setOutcome(event.target.value)}
      />
    </DeliverableForm>
  );
}
