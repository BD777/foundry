import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleMinus,
  Plus,
  Trash2,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
  PersonalAgentItemDeliverableActionInput,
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
import {
  awaitsAcceptance,
  type OpenTrackedChat,
} from "./item-deliverable-presentation";

const newDeliverable: PersonalAgentItemDeliverable = {
  id: "",
  text: "",
  doneWhen: "",
  state: "planned",
};

type Interaction =
  { kind: "outcome" | "add" } | { kind: "edit" | "reject"; id: string };

export function ItemDeliverables({
  item,
  onSave,
  onReview,
  onOpenTrackedChat,
}: {
  item: PersonalAgentItem;
  onSave: (
    target: PersonalAgentItem,
    choice: Pick<PersonalAgentItemPlanChoice, "deliverables" | "outcome">,
  ) => Promise<void>;
  onReview: (
    target: PersonalAgentItem,
    action: DeliverableAction,
    input: Omit<PersonalAgentItemDeliverableActionInput, "revision">,
  ) => Promise<void>;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const [active, setActive] = useState<{
    interaction: Interaction;
    base: PersonalAgentItem;
  }>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [error, setError] = useState("");
  const opener = useRef<HTMLElement>(null);
  const returnFocus = useRef(false);
  const deliverables = (active?.base ?? item).plan?.deliverables ?? [];
  const editable = item.status === "open" && !item.archivedAt;
  const drafts = deliverables.filter((value) => !value.confirmedAt).length;
  const awaiting = deliverables.filter(awaitsAcceptance).length;
  const disabled = busy || !!active;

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
  const run = async (write: () => Promise<void>, onSuccess?: () => void) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await write();
      onSuccess?.();
    } catch (reason) {
      setError(serverErrorText(reason));
    } finally {
      setBusy(false);
      running.current = false;
    }
  };
  const saveRow = (value: PersonalAgentItemDeliverable) => {
    if (!active) return;
    const rows = active.base.plan?.deliverables ?? [];
    const next = value.id
      ? rows.map((row) => (row.id === value.id ? value : row))
      : [...rows, value];
    void run(() => onSave(active.base, { deliverables: next }), close);
  };
  const review = (action: DeliverableAction, deliverableId?: string) =>
    void run(() => onReview(item, action, { deliverableId }));
  const updateRows = (rows: PersonalAgentItemDeliverable[]) =>
    void run(() => onSave(item, { deliverables: rows }));
  const move = (index: number, offset: number) => {
    const rows = [...deliverables];
    const target = index + offset;
    [rows[index], rows[target]] = [rows[target]!, rows[index]!];
    updateRows(rows);
  };
  const editorActions = { busy, error, onCancel: close };
  const interaction = active?.interaction;
  const editedId = interaction?.kind === "edit" ? interaction.id : undefined;
  const rejectedId =
    interaction?.kind === "reject" ? interaction.id : undefined;

  return (
    <section aria-busy={busy} className="grid min-w-0 gap-3">
      {!item.archivedAt && (drafts || awaiting || editable) ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {drafts || awaiting ? (
            <p className="mr-auto flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
              {drafts ? (
                <span>
                  {t("items.deliverables.draftCount", { count: drafts })}
                </span>
              ) : null}
              {drafts && awaiting ? <span aria-hidden="true">·</span> : null}
              {awaiting ? (
                <span>
                  {t("items.deliverables.acceptanceCount", { count: awaiting })}
                </span>
              ) : null}
            </p>
          ) : null}
          {drafts || editable ? (
            <div className="flex min-w-0 flex-wrap justify-end gap-2">
              {drafts ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => review("confirm")}
                >
                  <Check size={14} aria-hidden="true" />
                  {t("items.deliverables.confirmAll")}
                </Button>
              ) : null}
              {editable ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled || deliverables.length >= 12}
                  onClick={(event) =>
                    start({ kind: "add" }, event.currentTarget)
                  }
                >
                  <Plus size={14} aria-hidden="true" />
                  {t("items.deliverables.add")}
                </Button>
              ) : null}
            </div>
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
                void run(() => onSave(active.base, { outcome }), close)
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
                onSelect: () =>
                  updateRows(
                    deliverables.map((row) =>
                      row.id === value.id ? { ...row, state: "dropped" } : row,
                    ),
                  ),
              },
            ];
            if (!value.confirmedAt) {
              menu.push({
                key: "delete",
                label: t("items.deliverables.remove"),
                icon: <Trash2 size={15} aria-hidden="true" />,
                tone: "danger",
                onSelect: () =>
                  updateRows(deliverables.filter((row) => row.id !== value.id)),
              });
            }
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
                    onConfirm={() => review("confirm", value.id)}
                    onAccept={() => review("accept", value.id)}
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
                              () => {
                                opener.current = card;
                                close();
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
