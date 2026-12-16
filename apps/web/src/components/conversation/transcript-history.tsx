import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button";
import { formatBytes } from "../../lib/format";
import { cn } from "../../lib/cn";
import type { TranscriptLoadState } from "./transcript-loader";
import { Spinner } from "../ui/loading";

const historyRow =
  "fdy-chat-history flex flex-wrap items-center justify-center gap-2.5 px-4 pt-1 pb-3 text-sm text-ink-muted";

/**
 * The top of a transcript: how its loading goes (with a retry once it is
 * slow or failed) and the way to older messages.
 */
export function ChatTranscriptHistory({
  moreEarlier = false,
  onLoadEarlier,
  onRetry,
  state,
}: {
  /**
   * Older messages the loader does not page yet (earlier sessions the
   * caller reads apart): offered as its own are.
   */
  moreEarlier?: boolean;
  onLoadEarlier: () => void;
  onRetry: () => void;
  state: TranscriptLoadState;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const hasEarlier = Object.keys(state.earlier).length > 0 || moreEarlier;
  // Once older messages were offered, their row stays, as the conversation's
  // start: it sits above every message, so if it went away when the last of
  // them arrived, everything the person is reading would move up.
  const [offeredEarlier, setOfferedEarlier] = useState(hasEarlier);
  if (hasEarlier && !offeredEarlier) setOfferedEarlier(true);
  if (!state.loading && !state.failed && !hasEarlier && !state.earlierFailed)
    return offeredEarlier ? (
      <div className={historyRow} data-state="start">
        <span className="inline-flex min-h-[30px] items-center text-ink-faint">
          {t("chat:history.start")}
        </span>
      </div>
    ) : null;
  const progress = state.progress
    ? state.progress.totalBytes
      ? `${Math.min(99, Math.round((state.progress.loadedBytes / state.progress.totalBytes) * 100))}%`
      : formatBytes(state.progress.loadedBytes, {
          atLeastKB: true,
          mbDigits: "adaptive",
        })
    : "";
  const status =
    state.loading || state.failed
      ? state.slow
        ? t("chat:history.slow")
        : state.failed
          ? t("chat:history.failed")
          : t("chat:history.loading")
      : state.earlierFailed
        ? t("chat:history.earlierFailed")
        : "";
  return (
    <div
      className={historyRow}
      aria-live="polite"
      data-state={state.failed || state.earlierFailed ? "error" : "loading"}
    >
      {status ? (
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-2",
            (state.failed || state.earlierFailed) && "text-error-text",
          )}
        >
          {state.loading ? <Spinner /> : null}
          {status}
          {state.loading && progress ? (
            <span className="text-ink-faint tabular-nums">{progress}</span>
          ) : null}
        </span>
      ) : null}
      {state.slow || state.failed ? (
        <Button onClick={onRetry} size="sm" variant="secondary">
          {t("common:actions.retry")}
        </Button>
      ) : null}
      {!state.loading && (hasEarlier || state.earlierFailed) ? (
        <Button
          busy={state.loadingEarlier}
          disabled={!hasEarlier}
          onClick={onLoadEarlier}
          size="sm"
          variant="secondary"
        >
          {state.loadingEarlier
            ? t("chat:history.loadingEarlier")
            : state.earlierFailed
              ? t("common:actions.retry")
              : t("chat:history.loadEarlier")}
        </Button>
      ) : null}
    </div>
  );
}
