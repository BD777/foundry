import { DocumentRefs } from "../../components/workspace/document-refs";
import { TurnReplyLink } from "../../components/conversation/turn-reply-link";
import { useId, useState, type ReactNode } from "react";
import { ArrowUpRight, MessageCircleQuestion } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import {
  emptyQuestionResponse,
  QuestionBackground,
  type QuestionResponse,
} from "../../components/conversation/question-fields";
import { QuestionForm } from "../../components/conversation/question-form";
import { IconBox } from "../../components/ui/icon-box";
import { RowMenu } from "../../components/ui/row-menu";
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
  const { t: chat } = useTranslation("conversation");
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
  const first = questions[0]!;
  const summary = chat("question.titleMany", { count: questions.length });
  const formQuestions = questions.map((question) => ({
    title: pendingQuestionPrompt(question),
    header: question.questionDetails?.header,
    detail: question.questionDetails?.background,
    multiSelect: question.questionDetails?.multiSelect,
  }));
  const setAnswer = (id: string, answer: QuestionResponse) => {
    drafts?.set(id, { ...drafts.get(id), answer });
    setAnswers((current) => ({ ...current, [id]: answer }));
  };
  const submit = async (replies: string[]) => {
    if (readOnly || sending || sent) return;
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
      heading={
        <div className="grid min-w-0 gap-0.5">
          {rowHeader ? null : (
            <PendingQuestionHeader
              item={first}
              title={summary}
              titleId={titleId}
            />
          )}
          {sourceLine}
        </div>
      }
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
      {first.context?.trim() ? (
        <QuestionBackground className="mx-3 mb-2 sm:mx-4">
          {first.context}
        </QuestionBackground>
      ) : null}
      <DocumentRefs className="mx-3 mb-2 sm:mx-4" refs={first.refs} />
      {first.askedInputId && first.sessionId ? (
        <TurnReplyLink
          className="mx-3 mb-2 sm:mx-4"
          inputId={first.askedInputId}
          sessionId={first.sessionId}
        />
      ) : null}
      <QuestionForm
        busy={sending || sent}
        choices={choices}
        multiline
        numberedFreeText
        onChange={(index, response) =>
          setAnswer(questions[index]!.id, response)
        }
        onSubmit={submit}
        questions={formQuestions}
        readOnly={readOnly}
        responses={questions.map(
          ({ id }) => answers[id] ?? emptyQuestionResponse,
        )}
      />
      {error ? <Alert size="compact" title={error} tone="error" /> : null}
    </PendingCardFrame>
  );
}
