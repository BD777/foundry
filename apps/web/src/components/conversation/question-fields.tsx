import { useId, useState, type ChangeEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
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

export function QuestionBackground({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
  const { t } = useTranslation("conversation");
  return (
    <QuestionProse
      clamp={12}
      className="fdy-pending-question-background"
      expandOnFocus
      previewLabel={t("question.background")}
      rootClassName={cn(
        "gap-1 rounded-lg bg-panel-soft px-3 py-2.5",
        className,
      )}
      size="xs"
      toggleClassName="font-semibold no-underline"
    >
      {children}
    </QuestionProse>
  );
}

const optionClass =
  "flex min-w-0 cursor-pointer items-start gap-[9px] rounded-sm px-2 py-1.5 text-sm leading-[1.4] text-ink hover:bg-control-ghost-hover has-[:checked]:bg-accent-tint has-[:checked]:font-[550] has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-(--fdy-accent)";

export function QuestionFields({
  approval,
  bordered,
  choices,
  customControl,
  customLabel,
  detail,
  disabled,
  index,
  labelledBy,
  multiline,
  multiSelect,
  onChange,
  prompt,
  readOnly,
  response,
  allowOther = true,
}: {
  approval?: boolean;
  bordered?: boolean;
  choices: readonly QuestionChoice[];
  customControl?: ReactNode;
  customLabel?: string;
  detail?: string;
  disabled?: boolean;
  index?: number;
  labelledBy?: string;
  multiline?: boolean;
  multiSelect?: boolean;
  onChange: (response: QuestionResponse) => void;
  prompt?: string;
  readOnly?: boolean;
  response: QuestionResponse;
  allowOther?: boolean;
}) {
  const { t } = useTranslation("conversation");
  const id = useId();
  const [focusCustom, setFocusCustom] = useState(false);
  const rowClass = cn(
    optionClass,
    bordered &&
      "rounded-lg border border-line-soft px-3 py-2.5 has-[:checked]:border-accent-line",
  );
  const Control = multiSelect ? Checkbox : Radio;
  const customName =
    customLabel ??
    (choices.length
      ? t(approval ? "question.denyWithReason" : "question.other")
      : t("question.freeText"));
  const customInput = {
    "aria-label": customName,
    "data-question": index,
    autoFocus: focusCustom,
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
      className={cn(
        "m-0 grid min-w-0 gap-1.5 border-0 p-0",
        bordered && "gap-3",
      )}
      disabled={disabled || readOnly}
    >
      {prompt ? (
        <div className="min-w-0" id={id}>
          <QuestionProse
            clamp={3}
            className={cn(
              "font-semibold",
              bordered && "text-md leading-normal font-[650]",
            )}
            tone="ink"
          >
            {prompt}
          </QuestionProse>
        </div>
      ) : null}
      {detail && approval ? (
        <QuestionProse clamp={4} tone="ink">
          {detail}
        </QuestionProse>
      ) : null}
      {detail && !approval ? (
        <QuestionBackground>{detail}</QuestionBackground>
      ) : null}
      {choices.length ? (
        <div className={cn("grid min-w-0 gap-0.5", bordered && "gap-2")}>
          {choices.map((choice, at) => {
            const selected = response.indexes.includes(at);
            return (
              <label className={rowClass} key={at}>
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
                  <span
                    className={bordered ? "text-sm font-semibold" : undefined}
                  >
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
                      className={cn(
                        "text-xs font-normal text-ink-muted",
                        bordered && "text-xs",
                      )}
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
            <label className={rowClass}>
              <Control
                checked={response.custom}
                className="mt-0.5 flex-none"
                data-question={index}
                name={id}
                onChange={() => {
                  setFocusCustom(true);
                  onChange({
                    ...response,
                    custom: multiSelect ? !response.custom : true,
                    indexes: multiSelect ? response.indexes : [],
                  });
                }}
                value="other"
              />
              <span
                className={cn(
                  "min-w-0 wrap-anywhere",
                  bordered && "text-sm font-semibold",
                )}
              >
                {customName}
              </span>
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
