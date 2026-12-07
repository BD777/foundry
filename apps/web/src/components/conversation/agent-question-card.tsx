import { ChevronDown, ChevronUp, MessageCircleQuestion } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentQuestion } from "@bd777/foundry-protocol";
import { cn } from "../../lib/cn";
import { Badge, type BadgeProps } from "../ui/badge";
import { Button } from "../ui/button";
import { FieldHint } from "../ui/field";
import { agentQuestionReplyText } from "./agent-questions";
import { QuestionProse, type QuestionResponse } from "./question-fields";
import { initialQuestionResponse, QuestionForm } from "./question-form";
import type { ConversationQuestionState } from "./conversation-types";

/** A name and what was answered under it. */
const answersClass = "m-0 grid gap-1.5";
const answerLabelClass = "text-xs leading-[1.4] text-ink-muted";
const answerValueClass =
  "m-0 text-sm leading-[1.45] font-[550] wrap-anywhere text-ink";

const stateTones: Record<
  ConversationQuestionState | "sent",
  BadgeProps["tone"]
> = {
  waiting: "brass",
  answered: "online",
  sent: "online",
  assumed: "warn",
  unanswered: "neutral",
};

/**
 * The questions an Agent asked (Codex async questions, which do not wait;
 * Claude's AskUserQuestion, which holds its turn for a while; a child
 * session's, which wait for its next message) or an approval it asks for
 * (the plan, approve or deny): choices, the person's own answer, and where
 * they stand. Open while the Agent waits; otherwise collapsed to "Answer",
 * which reopens it.
 */
export function AgentQuestionCard({
  active,
  answers,
  itemId,
  onAnswer,
  questions,
  relayed = false,
  state,
}: {
  /** A turn runs: the answer goes into it, not into the next one. */
  active: boolean;
  answers?: string[];
  itemId: string;
  /** Sends the reply text once per `key`; why it failed, if it did. */
  onAnswer?: (text: string, key: string) => Promise<string | undefined>;
  questions: AgentQuestion[];
  /** Also asked of the session that started this one. */
  relayed?: boolean;
  state: ConversationQuestionState;
}) {
  const { t } = useTranslation("conversation");
  const approval = questions.some((question) => question.approval);
  // An approval's choices are canonical ("Approve", "Deny"): the answer
  // keeps them, the card shows them in the reader's language.
  const choiceLabel = (question: AgentQuestion, option: string) =>
    !question.approval
      ? option
      : option === "Approve"
        ? t("question.approve")
        : option === "Deny"
          ? t("question.deny")
          : option;
  const questionTitle = (question: AgentQuestion) =>
    question.approval && question.title === "Approve this plan?"
      ? t("question.approvalPlan")
      : question.title;
  const [open, setOpen] = useState(state === "waiting");
  const [responses, setResponses] = useState(() =>
    questions.map(initialQuestionResponse),
  );
  const change = (index: number, response: QuestionResponse) =>
    setResponses((current) =>
      current.map((value, at) => (at === index ? response : value)),
    );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<string[]>();
  const card = useRef<HTMLElement>(null);
  // Open while the Agent waits; collapsed once it stops waiting, unless
  // the person is answering in it right now.
  useEffect(() => {
    if (state === "waiting") setOpen(true);
    else if (!card.current?.contains(document.activeElement)) setOpen(false);
  }, [state]);
  const shown = state === "answered" ? "answered" : sent ? "sent" : state;
  const given = state === "answered" ? (answers ?? []) : (sent ?? []);
  const submit = async (values: string[]) => {
    if (busy || !onAnswer) return;
    setBusy(true);
    setError("");
    const failure = await onAnswer(
      agentQuestionReplyText(itemId, questions, values),
      `question:${itemId}`,
    );
    setBusy(false);
    if (failure) setError(failure);
    else setSent(values);
  };
  return (
    <section
      aria-label={approval ? t("question.approvalTitle") : t("question.title")}
      className={cn(
        "fdy-chat-question grid max-w-[640px] gap-2.5 rounded-xl bg-inset px-4 py-3.5",
        shown === "waiting" &&
          "bg-surface shadow-[0_0_0_1px_var(--fdy-accent-line),var(--shadow-md)]",
      )}
      ref={card}
      data-state={shown}
    >
      <div className="flex flex-wrap items-center gap-[7px] text-xs leading-[1.3] text-ink">
        <MessageCircleQuestion
          aria-hidden="true"
          className="flex-none text-brand-dark"
          size={15}
        />
        <strong className="font-[650]">
          {approval ? t("question.approvalTitle") : t("question.title")}
        </strong>
        <Badge tone={stateTones[shown]}>{t(`question.state.${shown}`)}</Badge>
      </div>
      {given.length ? (
        <dl className={answersClass}>
          {questions.map((question, index) =>
            given[index] ? (
              <div className="grid min-w-0 gap-0.5" key={index}>
                <dt className={answerLabelClass}>
                  <QuestionProse size="xs">
                    {questionTitle(question)}
                  </QuestionProse>
                </dt>
                <dd className={answerValueClass}>
                  {choiceLabel(question, given[index])}
                </dd>
              </div>
            ) : null,
          )}
        </dl>
      ) : open ? (
        <QuestionForm
          questions={questions}
          responses={responses}
          onChange={change}
          onSubmit={submit}
          onEscape={() => setOpen(false)}
          busy={busy}
          readOnly={!onAnswer}
          hint={
            <>
              <FieldHint>
                {state === "waiting" ? null : `${t("question.assumedHint")} `}
                {relayed && state === "waiting"
                  ? `${t("question.relayed")} `
                  : null}
                {active ? t("question.intoTurn") : t("question.nextTurn")}{" "}
                {questions.length > 1
                  ? t("question.shortcutsMany")
                  : t("question.shortcuts")}
              </FieldHint>
              {error ? (
                <FieldHint role="alert" tone="error">
                  {error}
                </FieldHint>
              ) : null}
            </>
          }
          actions={
            <Button onClick={() => setOpen(false)} size="sm" variant="ghost">
              <ChevronUp aria-hidden="true" size={13} />
              {t("question.collapse")}
            </Button>
          }
        />
      ) : (
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="min-w-0 flex-1 truncate text-xs leading-[1.4] text-ink-muted">
            {questions.map(questionTitle).join(" · ")}
          </span>
          <Button
            className="flex-none"
            disabled={!onAnswer}
            onClick={() => setOpen(true)}
            size="sm"
            variant="secondary"
          >
            <ChevronDown aria-hidden="true" size={13} />
            {t("question.answer")}
          </Button>
        </div>
      )}
    </section>
  );
}

/** A user message that answered questions: what it answered. */
export function AgentQuestionReplyView({
  replies,
}: {
  replies: { question: string; answer: string }[];
}) {
  const { t } = useTranslation("conversation");
  return (
    <div className="grid gap-1.5">
      <span className="inline-flex items-center gap-[5px] text-2xs font-[550] text-ink-faint">
        <MessageCircleQuestion aria-hidden="true" size={13} />
        {t("question.repliedTo")}
      </span>
      <dl className={answersClass}>
        {replies.map((reply, index) => (
          <div className="grid min-w-0 gap-0.5" key={index}>
            <dt className={answerLabelClass}>
              <QuestionProse size="xs">{reply.question}</QuestionProse>
            </dt>
            <dd className={answerValueClass}>{reply.answer}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
