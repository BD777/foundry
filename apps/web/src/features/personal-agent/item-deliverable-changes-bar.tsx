import { Check, CircleAlert, MessageSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/loading";
import { cn } from "../../lib/cn";
import type { DeliverableChangesStatus } from "./item-deliverable-changes";

/**
 * Where the person's saved changes stand on their way to the assistant:
 * waiting to go as one message, going, gone, or not sent. A strip of the
 * pane under its tabs, outside the scrolling content, so it stays in view
 * and never covers a card.
 */
export function DeliverableChangesBar({
  status,
  onSend,
}: {
  status: DeliverableChangesStatus;
  onSend: () => void;
}) {
  const { t } = useTranslation("personalAgent");
  if (status.kind === "idle") return null;
  const failed = status.kind === "failed";
  const action =
    status.kind === "pending"
      ? t("items.deliverables.changes.sendNow")
      : failed
        ? t("items.deliverables.changes.retry")
        : undefined;
  return (
    <div
      aria-live="polite"
      className={cn(
        "flex min-w-0 flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-panel px-4 py-2 text-xs sm:px-6",
        failed ? "text-error-text" : "text-ink-muted",
      )}
    >
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-2">
        {status.kind === "sending" ? (
          <Spinner size={14} className="mt-px" />
        ) : (
          (() => {
            const Icon =
              status.kind === "sent"
                ? Check
                : failed
                  ? CircleAlert
                  : MessageSquare;
            return (
              <Icon size={14} aria-hidden="true" className="mt-px shrink-0" />
            );
          })()
        )}
        <span className="min-w-0">
          {t(`items.deliverables.changes.${status.kind}`, {
            count: status.count,
          })}
          {failed ? <> · {status.error}</> : null}
        </span>
      </span>
      {action ? (
        <Button size="sm" variant="secondary" onClick={onSend}>
          {action}
        </Button>
      ) : null}
    </div>
  );
}
