import { useId, useState } from "react";
import { ArrowUpRight, MessageCircleQuestion } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { Textarea } from "../../components/ui/field";
import { IconBox } from "../../components/ui/icon-box";
import { RowMenu } from "../../components/ui/row-menu";
import { cn } from "../../lib/cn";
import { pendingOptionLabel } from "./pending-model";
import { PendingQuestionChoices } from "./pending-question-card";
import type { PendingItems } from "./use-pending-items";

import type { PendingAnswer, PendingDrafts } from "./use-pending-draft";

import {
  PendingCardFrame,
  type PendingCardRowHeader,
} from "./pending-card-frame";

export function PendingQuestionSet({
  questions,
  drafts,
  compact,
  readOnly,
  onOpenMessage,
  replySet,
  rowHeader,
}: {
  questions: PendingItem[];
  drafts?: PendingDrafts;
  compact: boolean;
  readOnly: boolean;
  onOpenMessage: (item: PendingItem) => void;
  replySet: PendingItems["replySet"];
  rowHeader?: PendingCardRowHeader;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const hintId = useId();
  const [answers, setAnswers] = useState<
    Record<string, PendingAnswer | undefined>
  >(() =>
    Object.fromEntries(
      questions.map(({ id }) => [id, drafts?.get(id)?.answer]),
    ),
  );
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const replies = questions.map((question) => {
    const answer = answers[question.id];
    return answer && "option" in answer
      ? pendingOptionLabel(answer.option)
      : (answer?.text.trim() ?? "");
  });
  const complete = replies.every(Boolean);
  const disabled = readOnly || sending || sent;
  const count = questions.length;
  const first = questions[0]!;
  const title = t("item.questionSet", { count });
  const setAnswer = (id: string, answer: PendingAnswer) => {
    drafts?.set(id, { ...drafts.get(id), answer });
    setAnswers((current) => ({ ...current, [id]: answer }));
  };
  const submit = async () => {
    if (!complete || disabled) return;
    setSending(true);
    setError("");
    try {
      await replySet(questions, replies);
      setSent(true);
    } catch (reason) {
      setError(
        t("item.sendFailed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    } finally {
      setSending(false);
    }
  };
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      standaloneClassName={cn(
        "grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3",
        compact ? "gap-x-2.5 px-1 py-2" : "px-4 py-3.5 max-[640px]:px-3",
      )}
      data-question="true"
      data-state="open"
      icon={
        <IconBox
          aria-hidden="true"
          size={compact ? "composer" : "chat"}
          tone="brass"
        >
          <MessageCircleQuestion size={compact ? 13 : 15} />
        </IconBox>
      }
      menu={
        <RowMenu
          items={[
            {
              key: "open",
              label: t("item.openMessage"),
              icon: <ArrowUpRight aria-hidden="true" size={15} />,
              onSelect: () => onOpenMessage(first),
            },
          ]}
          label={t("item.more", { title })}
        />
      }
    >
      <form
        className="grid min-w-0 gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {rowHeader ? null : (
          <strong className="text-sm text-ink" id={titleId}>
            {title}
          </strong>
        )}
        {questions.map((question, index) => {
          const answer = answers[question.id];
          const options = Boolean(question.options?.length);
          const typed = answer && "text" in answer ? answer.text : undefined;
          const label = t("item.answerFor", { number: index + 1 });
          const fieldId = `${titleId}-answer-${index}`;
          return (
            <fieldset className="grid min-w-0 gap-1.5" key={question.id}>
              <legend className="w-full text-xs font-medium text-ink-muted">
                {index + 1}/{count}
                {question.questionDetails?.header
                  ? ` · ${question.questionDetails.header}`
                  : ""}
              </legend>
              <ClampedText
                clamp={2}
                className="font-semibold"
                tone="ink"
                size={compact ? "xs" : "sm"}
              >
                {question.excerpt.trim() || question.title}
              </ClampedText>
              {options ? (
                <PendingQuestionChoices
                  item={question}
                  disabled={disabled}
                  sendingOption=""
                  selectedOption={
                    answer && "option" in answer ? answer.option : ""
                  }
                  onChoose={(option) => setAnswer(question.id, { option })}
                />
              ) : null}
              {!readOnly && (!options || typed !== undefined) ? (
                <div className="grid gap-1">
                  <label className="text-xs text-ink-muted" htmlFor={fieldId}>
                    {label}
                  </label>
                  <Textarea
                    autoGrow
                    disabled={disabled}
                    id={fieldId}
                    onChange={(event) =>
                      setAnswer(question.id, { text: event.target.value })
                    }
                    rows={2}
                    tone="boxed"
                    value={typed ?? ""}
                  />
                </div>
              ) : !readOnly && options ? (
                <Button
                  className="justify-self-start"
                  disabled={disabled}
                  onClick={() => setAnswer(question.id, { text: "" })}
                  size="sm"
                  variant="ghost"
                >
                  {t("item.questionReply")}
                </Button>
              ) : null}
              {question.questionDetails?.background ? (
                <ClampedText
                  clamp={2}
                  previewLabel={t("item.questionBackground")}
                  size="xs"
                >
                  {question.questionDetails.background}
                </ClampedText>
              ) : null}
            </fieldset>
          );
        })}
        {!readOnly ? (
          <div className="grid gap-1 justify-items-start">
            <Button
              aria-describedby={!complete ? hintId : undefined}
              busy={sending}
              disabled={disabled || !complete}
              size="sm"
              type="submit"
              variant={complete ? "primary" : "secondary"}
            >
              {t("item.sendAnswers")}
            </Button>
            {!complete ? (
              <span className="text-xs text-ink-muted" id={hintId}>
                {t("item.answerEveryQuestion")}
              </span>
            ) : null}
          </div>
        ) : null}
        {error ? <Alert size="compact" title={error} tone="error" /> : null}
      </form>
    </PendingCardFrame>
  );
}
