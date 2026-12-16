import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentInboxEntry,
  PersonalAgentOperationSummary,
} from "@bd777/foundry-protocol";
import {
  actOnPersonalAgentInbox,
  retryFailedPersonalAgentOperation,
} from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ButtonRow } from "../../components/ui/button-row";
import { FieldHint } from "../../components/ui/field";
import { assistantInbox, useLive } from "../../live";
import { serverErrorText } from "../../lib/errors";
import type { ItemActivityView } from "./item-activity";

/**
 * An item that went wrong with nobody on it (activity tier attention): what
 * happened in plain words, and the actions that already exist for it: retry
 * the failed message (the inbox retry the conversation and Needs you offer),
 * retry a failed step (the operation retry), or ask the assistant to go on.
 * Once the person is asked about it (its item_attention entry), `reply`
 * answers that entry here, so the item page says it in one place.
 */
export function ItemAttention({
  activity,
  assistantId,
  busy,
  dispatch,
  itemId,
  onAskContinue,
  onChanged,
  reply,
}: {
  activity: ItemActivityView;
  assistantId?: string;
  busy: boolean;
  /** The step the activity speaks of (activityOperation). */
  dispatch?: PersonalAgentOperationSummary;
  itemId: string;
  onAskContinue?: () => void;
  onChanged: () => Promise<void>;
  /** The reply to the item's open item_attention entry, if it has one. */
  reply?: ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  if (activity.tier !== "attention" || !activity.explainKey) return null;
  const act = (change: () => Promise<unknown>) => {
    setActing(true);
    setError("");
    void change()
      .then(() => onChanged())
      .catch((reason: unknown) => setError(serverErrorText(reason)))
      .finally(() => setActing(false));
  };
  const retryStep =
    activity.reason === "dispatch_failed" && dispatch?.status === "failed"
      ? dispatch
      : undefined;
  return (
    <Alert
      actions={
        <>
          <ButtonRow>
            {activity.reason === "holder_failed" ? (
              <RetryFailedMessage
                assistantId={assistantId}
                busy={busy || acting}
                itemId={itemId}
                onRetry={(entry) =>
                  act(() =>
                    actOnPersonalAgentInbox(assistantId, entry.id, {
                      action: "retry",
                      revision: entry.revision,
                      requestId: crypto.randomUUID(),
                    }),
                  )
                }
              />
            ) : null}
            {retryStep ? (
              <Button
                busy={acting}
                disabled={busy}
                onClick={() =>
                  act(() =>
                    retryFailedPersonalAgentOperation(
                      assistantId,
                      retryStep.id,
                      retryStep.revision,
                    ),
                  )
                }
                size="compact"
              >
                {t("planning.dispatchRow.retry")}
              </Button>
            ) : null}
            {onAskContinue && activity.reason !== "device_offline" ? (
              <Button
                disabled={busy || acting}
                onClick={onAskContinue}
                size="compact"
                variant="secondary"
              >
                {t("items.detail.askContinue")}
              </Button>
            ) : null}
          </ButtonRow>
          {reply}
        </>
      }
      data-attention={activity.reason}
      role="status"
      size="compact"
      title={t(activity.labelKey as never)}
      tone={activity.tone === "error" ? "error" : "warning"}
    >
      {t(activity.explainKey as never)}
      {error ? (
        <FieldHint className="mt-1" role="alert" tone="error">
          {error}
        </FieldHint>
      ) : null}
    </Alert>
  );
}

/** The newest message of the item whose turn failed and that may be sent again. */
function failedMessage(
  inbox: readonly PersonalAgentInboxEntry[],
): PersonalAgentInboxEntry | undefined {
  let latest: PersonalAgentInboxEntry | undefined;
  for (const entry of inbox) {
    if (
      entry.resultStatus !== "failed" ||
      entry.status === "cancelled" ||
      entry.status === "dispatching" ||
      entry.dismissedAt
    )
      continue;
    if (!latest || entry.createdAt > latest.createdAt) latest = entry;
  }
  return latest;
}

function RetryFailedMessage({
  assistantId,
  busy,
  itemId,
  onRetry,
}: {
  assistantId?: string;
  busy: boolean;
  itemId: string;
  onRetry: (entry: PersonalAgentInboxEntry) => void;
}) {
  const { t } = useTranslation("personalAgent");
  // The item conversation's own inbox read (the same live entry); the
  // retry's write is announced and reads it again.
  const inbox = useLive(assistantInbox, { assistantId, itemId });
  const entry = failedMessage(inbox.data ?? []);
  if (!entry) return null;
  return (
    <Button busy={busy} onClick={() => onRetry(entry)} size="compact">
      {t("items.activity.retryMessage")}
    </Button>
  );
}
