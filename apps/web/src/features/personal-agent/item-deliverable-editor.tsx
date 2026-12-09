import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItemDeliverable } from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  FieldHint,
  Textarea,
  type TextareaProps,
} from "../../components/ui/field";
import { FieldLabel } from "../../components/ui/form-field";
import { SegmentedControl } from "../../components/ui/segmented-control";

const states = ["planned", "in_progress", "delivered", "dropped"] as const;

export function DeliverableField({
  label,
  hint,
  ...props
}: TextareaProps & { label: string; hint?: string }) {
  const hintId = useId();
  return (
    <div className="grid min-w-0 gap-1">
      <label className="grid min-w-0 gap-1">
        <FieldLabel as="span">{label}</FieldLabel>
        <Textarea
          autoGrow
          tone="boxed"
          aria-describedby={hint ? hintId : undefined}
          {...props}
        />
      </label>
      {hint ? (
        <FieldHint id={hintId} className="mt-0">
          {hint}
        </FieldHint>
      ) : null}
    </div>
  );
}

export function DeliverableForm({
  children,
  busy,
  error,
  submitLabel,
  label,
  onCancel,
  onSubmit,
}: {
  children: ReactNode;
  busy: boolean;
  error: string;
  submitLabel?: string;
  label: string;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation("personalAgent");
  return (
    <form
      aria-busy={busy}
      aria-label={label}
      className="grid min-w-0 gap-3"
      data-item-inline-form=""
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onSubmit();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onCancel();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          if (!busy) event.currentTarget.requestSubmit();
        }
      }}
    >
      {children}
      {error ? (
        <Alert tone="error" title={t("items.detail.actionFailed")}>
          {error}
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-xs text-ink-muted">
          {t(
            submitLabel
              ? "items.deliverables.rejectShortcut"
              : "items.deliverables.saveShortcut",
          )}
        </span>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={onCancel}
          >
            {t("items.detail.cancel")}
          </Button>
          <Button size="sm" variant="primary" type="submit" disabled={busy}>
            {busy
              ? t("items.detail.saving")
              : (submitLabel ?? t("items.detail.save"))}
          </Button>
        </div>
      </div>
    </form>
  );
}

type EditorActions = { busy: boolean; error: string; onCancel: () => void };

export function DeliverableEditor({
  value,
  onSave,
  ...actions
}: EditorActions & {
  value: PersonalAgentItemDeliverable;
  onSave: (value: PersonalAgentItemDeliverable) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const [draft, setDraft] = useState(value);
  const [validation, setValidation] = useState("");
  return (
    <DeliverableForm
      {...actions}
      label={t("items.deliverables.edit")}
      error={validation || actions.error}
      onSubmit={() => {
        const text = draft.text.trim();
        const doneWhen = draft.doneWhen.trim();
        const conclusion = draft.conclusion?.trim();
        if (!text || !doneWhen) {
          setValidation(t("items.deliverables.required"));
          return;
        }
        if (draft.state === "delivered" && !draft.refs?.length && !conclusion) {
          setValidation(t("items.deliverables.evidenceRequired"));
          return;
        }
        setValidation("");
        onSave({
          ...draft,
          text,
          doneWhen,
          conclusion,
          note: draft.note?.trim(),
        });
      }}
    >
      <DeliverableField
        label={t("items.deliverables.text")}
        autoFocus
        required
        maxLength={200}
        readOnly={actions.busy}
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      <DeliverableField
        label={t("items.deliverables.doneWhen")}
        hint={t("items.deliverables.doneWhenHint")}
        required
        maxLength={500}
        readOnly={actions.busy}
        value={draft.doneWhen}
        onChange={(event) =>
          setDraft({ ...draft, doneWhen: event.target.value })
        }
      />
      <div className="grid min-w-0 gap-1">
        <FieldLabel as="span">{t("items.deliverables.status")}</FieldLabel>
        <SegmentedControl
          aria-label={t("items.deliverables.status")}
          options={states.map((state) => ({
            value: state,
            label: t(`items.deliverables.state.${state}`),
            disabled: actions.busy,
          }))}
          value={draft.state}
          onValueChange={(state) => setDraft({ ...draft, state })}
          size="sm"
          wrap
        />
      </div>
      <DeliverableField
        label={t("items.deliverables.note")}
        maxLength={200}
        readOnly={actions.busy}
        value={draft.note ?? ""}
        onChange={(event) => setDraft({ ...draft, note: event.target.value })}
      />
      {draft.state === "delivered" || draft.conclusion ? (
        <DeliverableField
          label={t("items.deliverables.conclusion")}
          maxLength={1000}
          required={draft.state === "delivered" && !draft.refs?.length}
          readOnly={actions.busy}
          value={draft.conclusion ?? ""}
          onChange={(event) =>
            setDraft({ ...draft, conclusion: event.target.value })
          }
        />
      ) : null}
    </DeliverableForm>
  );
}

export function DeliverableRejection({
  onReject,
  ...actions
}: EditorActions & { onReject: (text: string) => void }) {
  const { t } = useTranslation("personalAgent");
  const [draft, setDraft] = useState("");
  const [validation, setValidation] = useState("");
  return (
    <DeliverableForm
      {...actions}
      error={validation || actions.error}
      label={t("items.deliverables.reject")}
      submitLabel={t("items.deliverables.reject")}
      onSubmit={() => {
        if (draft.trim()) {
          setValidation("");
          onReject(draft.trim());
        } else {
          setValidation(t("items.deliverables.rejectionRequired"));
        }
      }}
    >
      <DeliverableField
        autoFocus
        label={t("items.deliverables.rejection")}
        required
        maxLength={500}
        readOnly={actions.busy}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    </DeliverableForm>
  );
}
