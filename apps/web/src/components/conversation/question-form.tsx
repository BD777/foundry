import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AgentQuestion } from "@bd777/foundry-protocol";
import { Button } from "../ui/button";
import { agentOptionLabel } from "./agent-questions";
import {
  emptyQuestionResponse,
  questionAnswer,
  QuestionFields,
  type QuestionResponse,
} from "./question-fields";

const nativeApprovalTitle = "Approve this plan?";

export function initialQuestionResponse(
  question: AgentQuestion,
): QuestionResponse {
  return { ...emptyQuestionResponse, indexes: question.recommended ?? [] };
}

export function QuestionForm({
  questions,
  responses,
  onChange,
  onSubmit,
  onEscape,
  busy,
  readOnly,
  sendLabel,
  hint,
  actions,
  multiline,
}: {
  questions: readonly AgentQuestion[];
  responses: readonly QuestionResponse[];
  onChange: (index: number, response: QuestionResponse) => void;
  onSubmit: (answers: string[]) => void | Promise<void>;
  onEscape?: () => void;
  busy?: boolean;
  readOnly?: boolean;
  sendLabel?: string;
  hint?: ReactNode;
  actions?: ReactNode;
  multiline?: boolean;
}) {
  const { t } = useTranslation("conversation");
  const form = useRef<HTMLFormElement>(null);
  const visited = useRef(new Set<number>());
  const options = questions.map((q) =>
    (q.options ?? []).map((value, index) => {
      const recommended = q.recommended?.includes(index);
      const label =
        q.approval && value === "Approve"
          ? t("question.approve")
          : q.approval && value === "Deny"
            ? t("question.deny")
            : recommended
              ? agentOptionLabel(value)
              : value;
      return {
        value,
        label,
        description: q.descriptions?.[index],
        recommended,
      };
    }),
  );
  const answers = options.map(
    (choices, i) =>
      questionAnswer(
        choices,
        responses[i] ?? initialQuestionResponse(questions[i]!),
      ).text,
  );
  const ready = !busy && !readOnly && answers.every(Boolean);
  const submit = () => {
    if (ready) void onSubmit(answers);
  };
  const focusQuestion = (index: number) => {
    const group = form.current?.querySelectorAll("fieldset")[index];
    (
      group?.querySelector<HTMLInputElement>("input:checked") ??
      group?.querySelector<HTMLInputElement>("input, textarea")
    )?.focus();
  };
  const keys = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && onEscape && !busy) {
      event.preventDefault();
      onEscape();
      return;
    }
    const target = event.target as HTMLInputElement;
    if (target.dataset.question === undefined || busy || readOnly) return;
    const index = Number(target.dataset.question);
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (index < questions.length - 1) focusQuestion(index + 1);
      else {
        const unseen = questions.findIndex((_, i) => !visited.current.has(i));
        if (unseen >= 0) focusQuestion(unseen);
        else submit();
      }
      return;
    }
    if (target.type !== "radio" && target.type !== "checkbox") return;
    const choice = Number(event.key) - 1;
    if (
      !Number.isInteger(choice) ||
      choice < 0 ||
      choice >= (options[index]?.length ?? 0)
    )
      return;
    event.preventDefault();
    const q = questions[index]!;
    const response = responses[index] ?? initialQuestionResponse(q);
    onChange(index, {
      ...response,
      custom: Boolean(q.multiSelect && response.custom),
      indexes: q.multiSelect
        ? response.indexes.includes(choice)
          ? response.indexes.filter((i) => i !== choice)
          : [...response.indexes, choice]
        : [choice],
    });
  };
  return (
    <form
      ref={form}
      className="grid min-w-0 gap-4"
      onKeyDown={keys}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {questions.map((q, index) => (
        <QuestionFields
          approval={q.approval}
          choices={options[index]!}
          detail={q.detail}
          disabled={busy}
          header={q.header}
          index={index}
          key={index}
          multiline={multiline}
          multiSelect={q.multiSelect}
          onChange={(response) => onChange(index, response)}
          onFocus={() => visited.current.add(index)}
          prompt={
            q.approval && q.title === nativeApprovalTitle
              ? t("question.approvalPlan")
              : q.title
          }
          readOnly={readOnly}
          response={responses[index] ?? initialQuestionResponse(q)}
        />
      ))}
      {!readOnly ? (
        <div className="grid min-w-0 gap-2">
          {hint}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {actions}
            <Button
              busy={busy}
              disabled={!ready}
              size="sm"
              type="submit"
              variant="primary"
            >
              {busy ? t("question.sending") : (sendLabel ?? t("question.send"))}
            </Button>
          </div>
        </div>
      ) : null}
    </form>
  );
}
