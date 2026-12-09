import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AgentQuestion, ItemWaitSelection } from "@bd777/foundry-protocol";
import { cn } from "../../lib/cn";
import { Button } from "../ui/button";
import { SegmentedControl } from "../ui/segmented-control";
import { agentOptionLabel } from "./agent-questions";
import {
  emptyQuestionResponse,
  questionAnswer,
  QuestionFields,
  type QuestionChoice,
  type QuestionResponse,
} from "./question-fields";

/**
 * A scroller that has no bottom padding of its own (the Needs you sheet) lets
 * the action footer stick flush to its bottom edge. Padding would leave a gap
 * under a sticky footer, with the options scrolling through it.
 */
export const StickyQuestionFooterContext = createContext(false);

const nativeApprovalTitle = "Approve this plan?";

export function initialQuestionResponse(
  question: AgentQuestion,
): QuestionResponse {
  return { ...emptyQuestionResponse, indexes: question.recommended ?? [] };
}

export function QuestionForm({
  questions,
  choices,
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
  numberedFreeText,
}: {
  questions: readonly AgentQuestion[];
  /** Legacy pending questions already have canonical values and display labels. */
  choices?: readonly (readonly QuestionChoice[])[];
  responses: readonly QuestionResponse[];
  onChange: (index: number, response: QuestionResponse) => void;
  onSubmit: (
    answers: string[],
    selections: ItemWaitSelection[],
  ) => void | Promise<void>;
  onEscape?: () => void;
  busy?: boolean;
  readOnly?: boolean;
  sendLabel?: string;
  hint?: ReactNode;
  actions?: ReactNode;
  multiline?: boolean;
  numberedFreeText?: boolean;
}) {
  const { t } = useTranslation("conversation");
  const tabId = useId();
  const stickyFooter = useContext(StickyQuestionFooterContext);
  const [step, setStep] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const visited = useRef(new Set([0]));
  const index = Math.min(step, questions.length - 1);
  const question = questions[index];
  const multiple = questions.length > 1;
  const last = index === questions.length - 1;
  const options =
    choices ??
    questions.map((q) =>
      (q.options ?? []).map((value, at) => {
        const recommended = q.recommended?.includes(at);
        const label =
          q.approval && value === "Approve"
            ? t("question.approve")
            : q.approval && value === "Deny"
              ? t("question.deny")
              : recommended
                ? agentOptionLabel(value)
                : value;
        return { value, label, description: q.descriptions?.[at], recommended };
      }),
    );
  const selections = options.map((choices, at) =>
    questionAnswer(
      choices,
      responses[at] ?? initialQuestionResponse(questions[at]!),
    ),
  );
  const answers = selections.map(({ text }) => text);
  const answered = answers.filter(Boolean).length;
  const ready = !busy && !readOnly && last && answered === questions.length;
  const goTo = (next: number, focus = true) => {
    visited.current.add(next);
    moveFocus.current = focus;
    setStep(next);
  };
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (
      panel.current?.querySelector<HTMLElement>("input:checked") ??
      panel.current?.querySelector<HTMLElement>("input, textarea") ??
      panel.current
    )?.focus();
  }, [index]);
  const submit = () => {
    if (!ready) return;
    const unseen = questions.findIndex((_, at) => !visited.current.has(at));
    if (unseen >= 0) {
      goTo(unseen);
      return;
    }
    void onSubmit(
      answers,
      selections.map(({ indexes, custom }) => ({ indexes, custom })),
    );
  };
  if (!question) return null;
  const response = responses[index] ?? initialQuestionResponse(question);
  const currentChoices = options[index]!;
  const keys = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && onEscape && !busy) {
      event.preventDefault();
      onEscape();
      return;
    }
    if (busy || readOnly) return;
    const target = event.target as HTMLInputElement;
    const field = target.dataset.question !== undefined;
    const shortcut = event.metaKey || event.ctrlKey;
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      (shortcut || (field && target.tagName !== "TEXTAREA"))
    ) {
      event.preventDefault();
      if (!last) goTo(index + 1);
      else submit();
      return;
    }
    if (
      !field ||
      shortcut ||
      event.altKey ||
      (target.type !== "radio" && target.type !== "checkbox")
    )
      return;
    const choice = Number(event.key) - 1;
    if (
      !Number.isInteger(choice) ||
      choice < 0 ||
      choice >= currentChoices.length
    )
      return;
    event.preventDefault();
    onChange(index, {
      ...response,
      custom: Boolean(question.multiSelect && response.custom),
      indexes: question.multiSelect
        ? response.indexes.includes(choice)
          ? response.indexes.filter((at) => at !== choice)
          : [...response.indexes, choice]
        : [choice],
    });
  };
  return (
    <form
      className="grid min-w-0 grid-cols-1"
      onKeyDown={keys}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {multiple ? (
        <SegmentedControl
          aria-label={t("question.steps")}
          onValueChange={(value) => goTo(Number(value), false)}
          options={questions.map((q, at) => ({
            value: String(at),
            label: q.header?.trim() || t("question.step", { number: at + 1 }),
            description: answers[at] ? t("question.state.answered") : undefined,
            disabled: busy,
            icon: (
              <span
                aria-hidden="true"
                className={cn(
                  "grid size-5 shrink-0 place-items-center rounded-full bg-panel-soft text-2xs tabular-nums",
                  answers[at]
                    ? "bg-green-tint text-green"
                    : at === index && "bg-ink text-surface",
                )}
              >
                {answers[at] ? <Check size={12} /> : at + 1}
              </span>
            ),
          }))}
          tabId={tabId}
          tone="steps"
          value={String(index)}
        />
      ) : null}
      {questions.map((_, at) => (
        <div
          aria-labelledby={multiple ? `${tabId}-tab-${at}` : undefined}
          className="min-w-0 px-3 py-3 sm:px-4"
          hidden={at !== index}
          id={multiple ? `${tabId}-panel-${at}` : undefined}
          key={at}
          ref={at === index ? panel : undefined}
          role={multiple ? "tabpanel" : undefined}
          tabIndex={multiple ? 0 : undefined}
        >
          {at === index ? (
            <QuestionFields
              approval={question.approval}
              bordered
              choices={currentChoices}
              customLabel={
                numberedFreeText && !currentChoices.length
                  ? t("question.answerFor", { number: index + 1 })
                  : undefined
              }
              detail={question.detail}
              disabled={busy}
              index={index}
              multiline={multiline}
              multiSelect={question.multiSelect}
              onChange={(value) => onChange(index, value)}
              prompt={
                question.approval && question.title === nativeApprovalTitle
                  ? t("question.approvalPlan")
                  : question.title
              }
              readOnly={readOnly}
              response={response}
            />
          ) : null}
        </div>
      ))}
      {!readOnly ? (
        <div
          className={cn(
            "grid min-w-0 gap-2 border-t border-line-soft bg-panel-soft px-3 py-2.5 sm:px-4",
            stickyFooter && "sticky bottom-0 z-1",
          )}
        >
          {hint}
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
            {multiple ? (
              <div className="flex flex-1 flex-wrap gap-x-2 gap-y-0.5 text-xs text-ink-muted">
                <span
                  aria-live="polite"
                  className="whitespace-nowrap tabular-nums"
                >
                  {t("question.progress", {
                    answered,
                    count: questions.length,
                  })}
                </span>
                {!last ? (
                  <span className="whitespace-nowrap">
                    · {t("question.nextShortcut")}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {actions}
              {multiple && index > 0 ? (
                <Button
                  disabled={busy}
                  onClick={() => goTo(index - 1)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {t("question.previous")}
                </Button>
              ) : null}
              {last ? (
                <Button
                  busy={busy}
                  disabled={!ready}
                  key="submit"
                  size="sm"
                  type="submit"
                  variant="primary"
                >
                  {busy
                    ? t("question.sending")
                    : multiple
                      ? t("question.sendMany", { count: questions.length })
                      : (sendLabel ?? t("question.send"))}
                </Button>
              ) : (
                <Button
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                  key="next"
                  disabled={busy}
                  onClick={() => goTo(index + 1)}
                  size="sm"
                  type="button"
                  variant="primary"
                >
                  {t("question.next")}
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </form>
  );
}
