import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getAgentSessionAnswer,
  isAbortError,
  isNotFoundForCaller,
} from "../../api";
import { cn } from "../../lib/cn";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { LoadingState } from "../ui/loading";
import { MarkdownContent } from "./markdown-content";

/**
 * A link from a question card to the reply of the turn that asked it
 * (DEV-419): the card stays readable on its own, and the reply it came with
 * opens on top of it (above a Needs you dialog too; Esc closes it alone).
 */
export function TurnReplyLink({
  sessionId,
  inputId,
  className,
}: {
  sessionId: string;
  inputId: string;
  className?: string;
}) {
  const { t } = useTranslation("conversation");
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  return (
    <div className={cn("text-xs", className)}>
      <Button
        className="font-semibold"
        onClick={(event) => setOpener(event.currentTarget)}
        size="inline"
        variant="link"
      >
        {t("question.seeReply")}
      </Button>
      {opener ? (
        <TurnReplyDialog
          inputId={inputId}
          onClose={() => setOpener(null)}
          returnFocusTo={opener}
          sessionId={sessionId}
        />
      ) : null}
    </div>
  );
}

function TurnReplyDialog({
  sessionId,
  inputId,
  onClose,
  returnFocusTo,
}: {
  sessionId: string;
  inputId: string;
  onClose: () => void;
  returnFocusTo: HTMLElement;
}) {
  const { t } = useTranslation("conversation");
  const [reply, setReply] = useState<string>();
  // gone: the turn has not answered yet, or its answer is not there any
  // more; failed: the read did not get through and may on another try.
  const [failure, setFailure] = useState<"" | "gone" | "failed">("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailure("");
    setReply(undefined);
    getAgentSessionAnswer(
      sessionId,
      { inputId },
      { signal: controller.signal },
    ).then(
      (answer) => {
        if (!controller.signal.aborted) setReply(answer.text);
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        setFailure(isNotFoundForCaller(error) ? "gone" : "failed");
      },
    );
    return () => controller.abort();
  }, [sessionId, inputId, attempt]);
  return (
    <Dialog
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      size="preview"
      title={t("question.reply")}
    >
      {failure === "gone" ? (
        <p className="text-sm text-ink-muted" role="status">
          {t("question.replyGone")}
        </p>
      ) : failure === "failed" ? (
        <p
          className="flex flex-wrap items-center gap-x-2 text-sm text-ink-muted"
          role="alert"
        >
          {t("question.replyFailed")}
          <Button
            className="font-semibold"
            onClick={() => setAttempt((value) => value + 1)}
            size="inline"
            variant="link"
          >
            {t("question.replyRetry")}
          </Button>
        </p>
      ) : reply === undefined ? (
        <LoadingState label={t("question.replyLoading")} />
      ) : (
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <MarkdownContent variant="reading">{reply}</MarkdownContent>
        </div>
      )}
    </Dialog>
  );
}
