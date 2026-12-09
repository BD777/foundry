import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
} from "@bd777/foundry-protocol";
import { capturePersonalAgentInbox } from "../../api";
import { serverErrorText } from "../../lib/errors";

/** Quiet time after the person's last change before it goes to the assistant. */
export const deliverableChangeSendDelayMs = 20_000;

/**
 * One saved change the person made on the Deliverables tab. A later change
 * with the same key replaces it, so editing a card twice reads as one change.
 */
export type DeliverableChange =
  | {
      kind: "edited";
      before: PersonalAgentItemDeliverable;
      after: PersonalAgentItemDeliverable;
    }
  | { kind: "added" | "removed"; value: PersonalAgentItemDeliverable }
  | { kind: "rejected"; value: PersonalAgentItemDeliverable; reason: string }
  | { kind: "outcome"; outcome: string };

function changeKey(change: DeliverableChange) {
  switch (change.kind) {
    case "outcome":
      return "outcome";
    case "edited":
      return `deliverable:${change.after.id}`;
    case "rejected":
      return `rejected:${change.value.id}`;
    default:
      return `deliverable:${change.value.id}`;
  }
}

/** Two changes to one deliverable in one sitting are one change. */
function merged(
  previous: DeliverableChange | undefined,
  next: DeliverableChange,
): DeliverableChange | undefined {
  if (!previous) return next;
  if (previous.kind === "added" && next.kind === "edited")
    return { kind: "added", value: next.after };
  if (previous.kind === "added" && next.kind === "removed") return undefined;
  if (previous.kind === "edited" && next.kind === "edited")
    return { kind: "edited", before: previous.before, after: next.after };
  if (previous.kind === "edited" && next.kind === "removed")
    return { kind: "removed", value: previous.before };
  return next;
}

function criteriaLines(t: TFunction<"personalAgent">, doneWhen: string) {
  return doneWhen
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) =>
      t("items.deliverables.changes.criterion", {
        text: line.replace(/^(?:[-*•·]|\d+[.)、])\s+/, ""),
      }),
    );
}

/**
 * The person's changes as their one message to the item conversation, in
 * their language: what they changed, and the new wording where it matters.
 */
export function deliverableChangeMessage(
  t: TFunction<"personalAgent">,
  changes: DeliverableChange[],
): string {
  const lines = [t("items.deliverables.changes.messageIntro")];
  for (const change of changes) {
    switch (change.kind) {
      case "outcome":
        lines.push(
          change.outcome
            ? t("items.deliverables.changes.outcome", {
                outcome: change.outcome,
              })
            : t("items.deliverables.changes.outcomeCleared"),
        );
        break;
      case "added":
        lines.push(
          t("items.deliverables.changes.added", { text: change.value.text }),
          ...criteriaLines(t, change.value.doneWhen),
        );
        break;
      case "removed":
        lines.push(
          t("items.deliverables.changes.removed", { text: change.value.text }),
        );
        break;
      case "rejected":
        lines.push(
          t("items.deliverables.changes.rejected", {
            text: change.value.text,
            reason: change.reason,
          }),
        );
        break;
      case "edited": {
        const { before, after } = change;
        if (after.state === "dropped" && before.state !== "dropped") {
          lines.push(
            t("items.deliverables.changes.dropped", { text: after.text }),
          );
          break;
        }
        lines.push(
          t("items.deliverables.changes.edited", { text: before.text }),
        );
        if (after.text !== before.text)
          lines.push(
            t("items.deliverables.changes.renamed", { text: after.text }),
          );
        if (after.doneWhen !== before.doneWhen)
          lines.push(
            t("items.deliverables.changes.doneWhen"),
            ...criteriaLines(t, after.doneWhen).map((line) => `  ${line}`),
          );
        if (after.state !== before.state)
          lines.push(
            t("items.deliverables.changes.state", {
              state: t(`items.deliverables.state.${after.state}`),
            }),
          );
        if ((after.note ?? "") !== (before.note ?? ""))
          lines.push(
            t("items.deliverables.changes.note", { note: after.note || "—" }),
          );
        if ((after.conclusion ?? "") !== (before.conclusion ?? ""))
          lines.push(
            t("items.deliverables.changes.conclusion", {
              conclusion: after.conclusion || "—",
            }),
          );
        break;
      }
    }
  }
  return lines.join("\n");
}

export type DeliverableChangesStatus =
  | { kind: "idle" }
  | { kind: "pending"; count: number }
  | { kind: "sending"; count: number }
  | { kind: "sent"; count: number }
  | { kind: "failed"; count: number; error: string };

/**
 * Collects the person's saved changes to an item's deliverables and sends
 * them to the item conversation as one message: after a quiet moment, when
 * the person asks, or when they leave the tab. Holding (an editor open)
 * postpones the timed send.
 */
export function useDeliverableChanges(
  assistantId: string | undefined,
  item: Pick<PersonalAgentItem, "id">,
  holding: boolean,
) {
  const { t } = useTranslation("personalAgent");
  const [changes, setChanges] = useState<Map<string, DeliverableChange>>(
    () => new Map(),
  );
  const [status, setStatus] = useState<DeliverableChangesStatus>({
    kind: "idle",
  });
  const latest = useRef({ changes, t, assistantId, itemId: item.id });
  latest.current = { changes, t, assistantId, itemId: item.id };
  const sending = useRef(false);

  const send = useCallback(async () => {
    const { changes, t, assistantId, itemId } = latest.current;
    if (sending.current || !changes.size) return;
    sending.current = true;
    const batch = [...changes.values()];
    setStatus({ kind: "sending", count: batch.length });
    try {
      await capturePersonalAgentInbox(assistantId, {
        itemId,
        messageId: crypto.randomUUID(),
        text: deliverableChangeMessage(t, batch),
      });
      setChanges((current) => {
        const rest = new Map(current);
        for (const [key, value] of current)
          if (batch.includes(value)) rest.delete(key);
        return rest;
      });
      setStatus({ kind: "sent", count: batch.length });
    } catch (reason) {
      setStatus({
        kind: "failed",
        count: batch.length,
        error: serverErrorText(reason),
      });
    } finally {
      sending.current = false;
    }
  }, []);

  const record = useCallback((change: DeliverableChange) => {
    setChanges((current) => {
      const key = changeKey(change);
      const next = new Map(current);
      const value = merged(current.get(key), change);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!changes.size) {
      setStatus((current) =>
        current.kind === "pending" ? { kind: "idle" } : current,
      );
      return;
    }
    if (!sending.current)
      setStatus((current) =>
        current.kind === "failed"
          ? { ...current, count: changes.size }
          : { kind: "pending", count: changes.size },
      );
    if (holding) return;
    const timer = window.setTimeout(
      () => void send(),
      deliverableChangeSendDelayMs,
    );
    return () => window.clearTimeout(timer);
  }, [changes, holding, send]);

  useEffect(() => {
    const leave = () => void send();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [send]);

  return { status, record, send };
}
