import { useId, type ChangeEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "../ui/badge";
import { ClampedText, type ClampedTextProps } from "../ui/clamped-text";
import { Checkbox, Radio, Textarea, TextInput } from "../ui/field";
import { MarkdownContent } from "./markdown-content";

export interface QuestionChoice {
  label: string;
  value: string;
  description?: string;
  recommended?: boolean;
}

export interface QuestionResponse {
  indexes: number[];
  custom: boolean;
  text: string;
}

export const emptyQuestionResponse: QuestionResponse = {
  indexes: [],
  custom: false,
  text: "",
};

export function questionAnswer(
  choices: readonly QuestionChoice[],
  response: QuestionResponse,
) {
  const indexes = choices.flatMap((_, index) =>
    response.indexes.includes(index) ? [index] : [],
  );
  const custom = response.custom || !choices.length ? response.text.trim() : "";
  const text = [
    ...indexes.map((index) => choices[index]!.value),
    ...(custom ? [custom] : []),
  ].join(", ");
  return { indexes, custom, text };
}

export function QuestionProse({
  children,
  ...props
}: Omit<ClampedTextProps, "as" | "children"> & { children: string }) {
  return (
    <ClampedText as="div" {...props}>
      <MarkdownContent preserveBreaks>{children}</MarkdownContent>
    </ClampedText>
  );
}

const optionClass =
  "flex min-w-0 cursor-pointer items-start gap-[9px] rounded-sm px-2 py-1.5 text-sm leading-[1.4] text-ink hover:bg-control-ghost-hover has-[:checked]:bg-accent-tint has-[:checked]:font-[550] has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-(--fdy-accent)";

export function QuestionFields({
  approval,
  choices,
  customControl,
  customLabel,
  detail,
  disabled,
  header,
  index,
  labelledBy,
  multiline,
  multiSelect,
  onChange,
  onFocus,
  prompt,
  readOnly,
  response,
  allowOther = true,
}: {
  approval?: boolean;
  choices: readonly QuestionChoice[];
  customControl?: ReactNode;
  customLabel?: string;
  detail?: string;
  disabled?: boolean;
  header?: string;
  index?: number;
  labelledBy?: string;
  multiline?: boolean;
  multiSelect?: boolean;
  onChange: (response: QuestionResponse) => void;
  onFocus?: () => void;
  prompt?: string;
  readOnly?: boolean;
  response: QuestionResponse;
  allowOther?: boolean;
}) {
  const { t } = useTranslation("conversation");
  const id = useId();
  const Control = multiSelect ? Checkbox : Radio;
  const customName =
    customLabel ??
    (choices.length
      ? t(approval ? "question.denyWithReason" : "question.other")
      : t("question.freeText"));
  const customInput = {
    "aria-label": customName,
    "data-question": index,
    autoFocus: Boolean(choices.length),
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange({ ...response, text: event.target.value }),
    placeholder: t(
      approval ? "question.denyPlaceholder" : "question.otherPlaceholder",
    ),
    tone: "boxed" as const,
    value: response.text,
  };
  return (
    <fieldset
      aria-labelledby={labelledBy ?? (prompt ? id : undefined)}
      className="m-0 grid min-w-0 gap-1.5 border-0 p-0"
      disabled={disabled || readOnly}
      onFocus={onFocus}
    >
      {header || prompt ? (
        <div className="grid min-w-0 gap-0.5" id={id}>
          {header ? (
            <span className="text-xs text-ink-muted">{header}</span>
          ) : null}
          {prompt ? (
            <QuestionProse clamp={3} className="font-semibold" tone="ink">
              {prompt}
            </QuestionProse>
          ) : null}
        </div>
      ) : null}
      {detail ? (
        <QuestionProse clamp={4} tone="ink">
          {detail}
        </QuestionProse>
      ) : null}
      {choices.length ? (
        <div className="grid min-w-0 gap-0.5">
          {choices.map((choice, at) => {
            const selected = response.indexes.includes(at);
            return (
              <label className={optionClass} key={at}>
                <Control
                  aria-describedby={
                    [
                      choice.recommended ? `${id}-rec-${at}` : "",
                      choice.description ? `${id}-detail-${at}` : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  aria-label={choice.label}
                  checked={selected}
                  className="mt-0.5 flex-none"
                  data-question={index}
                  name={id}
                  onChange={() =>
                    onChange({
                      ...response,
                      custom: Boolean(multiSelect && response.custom),
                      indexes: multiSelect
                        ? selected
                          ? response.indexes.filter((value) => value !== at)
                          : [...response.indexes, at]
                        : [at],
                    })
                  }
                  value={String(at)}
                />
                <span className="grid min-w-0 gap-0.5 whitespace-pre-wrap wrap-anywhere">
                  <span>
                    {choice.label}
                    {choice.recommended ? (
                      <>
                        {" "}
                        <Badge
                          className="fdy-pending-item-recommended"
                          dot={false}
                          id={`${id}-rec-${at}`}
                          size="xs"
                          tone="slate"
                        >
                          {t("question.recommended")}
                        </Badge>
                      </>
                    ) : null}
                  </span>
                  {choice.description ? (
                    <span
                      className="text-xs font-normal text-ink-muted"
                      id={`${id}-detail-${at}`}
                    >
                      {choice.description}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
          {allowOther && !readOnly ? (
            <label className={optionClass}>
              <Control
                checked={response.custom}
                className="mt-0.5 flex-none"
                data-question={index}
                name={id}
                onChange={() =>
                  onChange({
                    ...response,
                    custom: multiSelect ? !response.custom : true,
                    indexes: multiSelect ? response.indexes : [],
                  })
                }
                value="other"
              />
              <span className="min-w-0 wrap-anywhere">{customName}</span>
            </label>
          ) : null}
        </div>
      ) : null}
      {allowOther && !readOnly && (!choices.length || response.custom) ? (
        customControl !== undefined ? (
          customControl
        ) : multiline ? (
          <Textarea {...customInput} autoGrow rows={2} />
        ) : (
          <TextInput {...customInput} />
        )
      ) : null}
    </fieldset>
  );
}
