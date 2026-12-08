import { ChevronDown, ChevronUp, MessageCircleQuestion } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentQuestion } from "@bd777/foundry-protocol";
import { relativeWhen } from "../../lib/time-format";
import { Button } from "../ui/button";
import { FieldHint } from "../ui/field";
import { IconBox } from "../ui/icon-box";
import { RowMenu } from "../ui/row-menu";
import { agentQuestionReplyText } from "./agent-questions";
import {
  QuestionBackground,
  QuestionProse,
  type QuestionResponse,
} from "./question-fields";
import { initialQuestionResponse, QuestionForm } from "./question-form";
import type { ConversationQuestionState } from "./conversation-types";

/** A name and what was answered under it. */
const answersClass = "m-0 grid gap-1.5";
const answerLabelClass = "text-xs leading-[1.4] text-ink-muted";
const answerValueClass =
  "m-0 text-sm leading-[1.45] font-[550] wrap-anywhere text-ink";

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
  at,
  itemId,
  onAnswer,
  questions,
  relayed = false,
  state,
}: {
  /** A turn runs: the answer goes into it, not into the next one. */
  active: boolean;
  answers?: string[];
  at?: string;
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
  const title =
    questions.length > 1
      ? t("question.titleMany", { count: questions.length })
      : questions[0]?.header?.trim() ||
        t(approval ? "question.approvalTitle" : "question.title");
  const detail = questions[0]?.detail?.trim();
  const background =
    !approval &&
    detail &&
    questions.every((question) => question.detail?.trim() === detail)
      ? detail
      : undefined;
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
      aria-label={title}
      className="fdy-chat-question grid min-w-0 max-w-[640px] overflow-hidden rounded-xl border border-line-soft bg-panel"
      ref={card}
      data-state={shown}
    >
      <header className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 px-3 py-3 sm:px-4">
        <IconBox aria-hidden="true" size="chat" tone="brass">
          <MessageCircleQuestion size={15} />
        </IconBox>
        <div className="grid min-w-0 gap-0.5">
          <strong className="text-md leading-snug font-[650] text-ink wrap-anywhere">
            {title}
          </strong>
          <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs leading-snug text-ink-muted">
            <span className="truncate" title={t(`question.state.${shown}`)}>
              {t(`question.state.${shown}`)}
            </span>
            {at ? (
              <>
                <span aria-hidden="true">·</span>
                <time
                  className="shrink-0 tabular-nums"
                  dateTime={at}
                  title={at}
                >
                  {relativeWhen(at)}
                </time>
              </>
            ) : null}
          </div>
        </div>
        {open && !given.length && onAnswer ? (
          <RowMenu
            disabled={busy}
            items={[
              {
                key: "collapse",
                icon: <ChevronUp aria-hidden="true" size={13} />,
                label: t("question.collapse"),
                onSelect: () => setOpen(false),
              },
            ]}
            label={t("question.actions")}
          />
        ) : null}
      </header>
      {open && !given.length && background ? (
        <QuestionBackground className="mx-3 mb-2 sm:mx-4">
          {background}
        </QuestionBackground>
      ) : null}
      {given.length ? (
        <dl className={`${answersClass} px-3 pb-3 sm:px-4`}>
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
          questions={
            background
              ? questions.map((question) => ({
                  ...question,
                  detail: undefined,
                }))
              : questions
          }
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
        />
      ) : (
        <div className="flex min-w-0 items-center gap-2.5 px-3 pb-3 sm:px-4">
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
