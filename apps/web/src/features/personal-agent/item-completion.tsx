import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { serverErrorText } from "../../lib/errors";
import { DeliverableField } from "./item-deliverable-editor";

type CompleteItem = (
  item: PersonalAgentItem,
  reason?: string,
) => Promise<unknown>;

function unfinished(item: PersonalAgentItem) {
  return (item.plan?.deliverables ?? []).filter(
    ({ state }) => state !== "delivered" && state !== "dropped",
  );
}

export function useItemCompletion(
  onComplete: CompleteItem,
  onError: (error: string) => void,
) {
  const [prompt, setPrompt] = useState<PersonalAgentItem>();
  const [busyId, setBusyId] = useState("");
  const opener = useRef<HTMLElement>(null);
  const running = useRef(false);

  const submit = async (item: PersonalAgentItem, reason?: string) => {
    if (running.current) return;
    running.current = true;
    setBusyId(item.id);
    try {
      await onComplete(item, reason);
    } finally {
      setBusyId("");
      running.current = false;
    }
  };

  return {
    busyId,
    request: (item: PersonalAgentItem) => {
      if (running.current || prompt) return;
      onError("");
      if (unfinished(item).length) {
        opener.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        setPrompt(item);
      } else {
        void submit(item).catch((error) => onError(serverErrorText(error)));
      }
    },
    dialog: prompt ? (
      <CompletionDialog
        key={`completion:${prompt.id}`}
        busy={busyId === prompt.id}
        item={prompt}
        opener={opener.current}
        onClose={() => setPrompt(undefined)}
        onSubmit={(reason) => submit(prompt, reason)}
      />
    ) : null,
  };
}

function CompletionDialog({
  busy,
  item,
  opener,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  item: PersonalAgentItem;
  opener: HTMLElement | null;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const { t } = useTranslation("personalAgent");
  const formId = useId();
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  return (
    <Dialog
      busy={busy}
      title={t("items.completion.title")}
      description={t("items.completion.description", { item: item.text })}
      layout="compact"
      onClose={onClose}
      returnFocusTo={opener}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            {t("items.detail.cancel")}
          </Button>
          <Button
            size="sm"
            form={formId}
            variant="primary"
            type="submit"
            disabled={busy || !reason.trim()}
          >
            {t(busy ? "items.detail.saving" : "items.completion.submit")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid min-w-0 gap-3"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !reason.trim()) return;
          setError("");
          try {
            await onSubmit(reason.trim());
            onClose();
          } catch (failure) {
            setError(serverErrorText(failure));
          }
        }}
      >
        <ul className="grid list-disc gap-1 ps-5 text-sm wrap-anywhere">
          {unfinished(item).map(({ id, text }) => (
            <li key={id}>{text}</li>
          ))}
        </ul>
        <DeliverableField
          autoFocus
          required
          readOnly={busy}
          label={t("items.completion.reason")}
          maxLength={300}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
        {error ? (
          <Alert title={t("items.card.tickFailed")} tone="error">
            {error}
          </Alert>
        ) : null}
      </form>
    </Dialog>
  );
}
