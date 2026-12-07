import { useId, useState, type ReactNode } from "react";
import { ArrowUpRight, MessageCircleQuestion } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  emptyQuestionResponse,
  questionAnswer,
  QuestionFields,
  QuestionProse,
  type QuestionResponse,
} from "../../components/conversation/question-fields";
import { IconBox } from "../../components/ui/icon-box";
import { RowMenu } from "../../components/ui/row-menu";
import { pendingQuestionSummary } from "../../lib/pending-display";
import { cn } from "../../lib/cn";
import {
  PendingQuestionHeader,
  pendingQuestionChoices,
  pendingQuestionPrompt,
} from "./pending-question-card";
import {
  PendingCardFrame,
  type PendingCardRowHeader,
} from "./pending-card-frame";
import type { PendingItems } from "./use-pending-items";

import type { PendingDrafts } from "./use-pending-draft";

export function PendingQuestionSet({
  questions,
  drafts,
  compact,
  readOnly,
  onOpenMessage,
  replySet,
  rowHeader,
  sourceLine,
}: {
  questions: PendingItem[];
  drafts?: PendingDrafts;
  compact: boolean;
  readOnly: boolean;
  onOpenMessage: (item: PendingItem) => void;
  replySet: PendingItems["replySet"];
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const hintId = useId();
  const [answers, setAnswers] = useState<
    Record<string, QuestionResponse | undefined>
  >(() =>
    Object.fromEntries(
      questions.map(({ id }) => [id, drafts?.get(id)?.answer]),
    ),
  );
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const choices = questions.map((item) =>
    pendingQuestionChoices(item, (option) => option),
  );
  const replies = questions.map(
    (question, index) =>
      questionAnswer(
        choices[index]!,
        answers[question.id] ?? emptyQuestionResponse,
      ).text,
  );
  const complete = replies.every(Boolean);
  const disabled = readOnly || sending || sent;
  const first = questions[0]!;
  const summary = pendingQuestionSummary(
    {
      ...first,
      questionSetHeaders: questions.map((item) => item.questionDetails?.header),
    },
    t,
  );
  const setAnswer = (id: string, answer: QuestionResponse) => {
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
      className={cn("gap-x-3", compact ? "gap-x-2.5" : "")}
      standaloneClassName={cn(
        "grid-cols-[auto_minmax(0,1fr)_auto]",
        compact ? "px-1 py-2" : "px-4 py-3.5 max-[640px]:px-3",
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
          label={t("item.more", { title: summary })}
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
        <div className="grid min-w-0 gap-0.5">
          {rowHeader ? (
            <span className="text-xs text-ink-muted">{summary}</span>
          ) : (
            <PendingQuestionHeader
              item={first}
              title={summary}
              titleId={titleId}
            />
          )}
          {sourceLine}
        </div>
        {first.context?.trim() ? (
          <QuestionProse
            clamp={2}
            previewLabel={t("item.questionBackground")}
            size="xs"
            tone="ink"
          >
            {first.context}
          </QuestionProse>
        ) : null}
        {questions.map((question, index) => (
          <QuestionFields
            choices={choices[index]!}
            customLabel={
              !choices[index]!.length
                ? t("item.answerFor", { number: index + 1 })
                : undefined
            }
            detail={question.questionDetails?.background}
            disabled={disabled}
            header={question.questionDetails?.header}
            key={question.id}
            multiline
            multiSelect={question.questionDetails?.multiSelect}
            onChange={(response) => setAnswer(question.id, response)}
            prompt={pendingQuestionPrompt(question)}
            readOnly={readOnly}
            response={answers[question.id] ?? emptyQuestionResponse}
          />
        ))}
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
