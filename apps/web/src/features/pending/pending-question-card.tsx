import { ChevronRight, Quote } from "lucide-react";
import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PendingItem, PendingOrigin } from "../../api";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { RadioGroup, RadioGroupRow } from "../../components/ui/radio-group";
import { clockTime } from "../../lib/time-format";
import { pendingOptionLabel, textContains } from "./pending-model";

export function PendingQuestionContent({
  children,
  compact,
  item,
  meta,
  showTopic,
  titleId,
  topic,
}: {
  children: ReactNode;
  compact: boolean;
  item: PendingItem;
  meta: ReactNode;
  showTopic: boolean;
  titleId: string;
  topic: string;
}) {
  const { t } = useTranslation("pending");
  const requester = item.conversationAssistant
    ? item.conversationAssistant.name || t("page.defaultAssistant")
    : item.sessionTitle || item.assistantName || t("page.defaultAssistant");
  const ask = item.excerpt.trim() || item.title;
  const background = Array.from(
    new Set(
      [item.questionDetails?.background, item.context, item.note]
        .map((text) => text?.trim())
        .filter((text): text is string =>
          Boolean(text && !textContains(ask, text)),
        ),
    ),
  ).join("\n\n");
  return (
    <div className="grid min-w-0 gap-2.5">
      <div className="grid min-w-0 gap-0.5">
        {showTopic ? (
          <div className="flex min-w-0 items-baseline gap-1.5 text-xs">
            <strong
              className="fdy-pending-item-title min-w-0 truncate font-semibold text-ink"
              id={titleId}
              title={topic}
            >
              {topic}
            </strong>
            <span aria-hidden="true" className="text-ink-faint">
              ·
            </span>
            <span className="min-w-0 truncate text-ink-muted" title={requester}>
              {requester}
            </span>
          </div>
        ) : null}
        <ClampedText
          clamp={2}
          className="fdy-pending-question-ask font-semibold"
          moreLabel={t("item.showQuestion")}
          size={compact ? "xs" : "sm"}
          tone="ink"
        >
          {ask}
        </ClampedText>
      </div>
      {children}
      {background ? (
        <ClampedText
          clamp={2}
          className="fdy-pending-question-background"
          previewLabel={t("item.questionBackground")}
          size="xs"
        >
          {background}
        </ClampedText>
      ) : null}
      {item.origin || meta ? (
        <div className="grid min-w-0 gap-1">
          {item.origin ? (
            <Disclosure>
              <DisclosureSummary className="text-ink-muted">
                {t("item.yourMessage")}
              </DisclosureSummary>
              <PendingOriginLine origin={item.origin} />
            </Disclosure>
          ) : null}
          {meta}
        </div>
      ) : null}
    </div>
  );
}

export function PendingQuestionChoices({
  disabled,
  item,
  onChoose,
  sendingOption,
  selectedOption,
}: {
  disabled: boolean;
  item: PendingItem;
  onChoose: (option: string) => void;
  sendingOption: string;
  selectedOption?: string;
}) {
  const { t } = useTranslation("pending");
  const radio = selectedOption !== undefined;
  const choices = item.options?.map((option, index) => (
    <QuestionChoice
      description={item.questionDetails?.descriptions?.[index]}
      disabled={disabled}
      key={index}
      label={pendingOptionLabel(option)}
      onChoose={() => onChoose(option)}
      radioValue={radio ? option : undefined}
      recommended={option === item.recommendation}
      sending={sendingOption === option}
    />
  ));
  if (radio)
    return (
      <RadioGroup
        aria-label={t("item.options")}
        disabled={disabled}
        onValueChange={onChoose}
        value={selectedOption}
      >
        {choices}
      </RadioGroup>
    );
  return (
    <div
      aria-label={t("item.options")}
      className="grid min-w-0 gap-1.5"
      role="group"
    >
      {choices}
    </div>
  );
}

/** The answer button covers its row. Long copy can be expanded independently. */
function QuestionChoice({
  description,
  disabled,
  label,
  onChoose,
  recommended,
  sending,
  radioValue,
}: {
  description?: string;
  disabled: boolean;
  label: string;
  onChoose: () => void;
  recommended: boolean;
  sending: boolean;
  radioValue?: string;
}) {
  const { t } = useTranslation("pending");
  const descriptionId = useId();
  const recommendationId = `${descriptionId}-recommended`;
  const describedBy = [
    recommended ? recommendationId : "",
    description ? descriptionId : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="relative min-w-0">
      {radioValue !== undefined ? (
        <RadioGroupRow
          aria-describedby={describedBy || undefined}
          aria-label={label}
          value={radioValue}
        />
      ) : (
        <Button
          aria-describedby={describedBy || undefined}
          aria-label={label}
          aria-busy={sending || undefined}
          className="absolute inset-0 h-auto justify-end text-ink-muted"
          disabled={disabled}
          onClick={onChoose}
          size="sm"
          variant="choice"
        >
          <ChevronRight aria-hidden="true" size={15} />
        </Button>
      )}
      <div className="pointer-events-none relative grid min-w-0 gap-0.5 py-2 ps-2.5 pe-9">
        <ClampedText
          clamp={2}
          className="font-medium"
          size="xs"
          tone="ink"
          toggleClassName="pointer-events-auto"
        >
          {label}
          {recommended ? (
            <>
              {" "}
              <Badge
                className="fdy-pending-item-recommended align-middle"
                dot={false}
                id={recommendationId}
                size="xs"
                tone="slate"
              >
                {t("item.recommended")}
              </Badge>
            </>
          ) : null}
        </ClampedText>
        {description ? (
          <div id={descriptionId}>
            <ClampedText
              clamp={4}
              size="xs"
              toggleClassName="pointer-events-auto"
            >
              {description}
            </ClampedText>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Where an item began, so the person recalls what it is about: their own
 * words that set its work going, and where and when they said them.
 */
export function PendingOriginLine({ origin }: { origin: PendingOrigin }) {
  const { t } = useTranslation("pending");
  const where = origin.channel
    ? t(
        origin.conversationKind === "direct"
          ? "item.startedIn.direct"
          : "item.startedIn.group",
        { channel: origin.channel, name: origin.conversation || "" },
      )
    : t("item.startedIn.chat");
  return (
    <div className="fdy-pending-item-origin flex min-w-0 items-start gap-1.5 border-l-2 border-line-strong pl-2.5">
      <Quote
        aria-hidden="true"
        className="mt-0.5 flex-none text-ink-faint"
        size={12}
      />
      <ClampedText clamp={2} size="xs">
        <span className="text-ink-faint">
          {t("item.startedSaid", {
            where,
            when: clockTime(origin.at, { date: "short" }),
          })}
        </span>{" "}
        <span className="text-ink">{origin.text}</span>
      </ClampedText>
    </div>
  );
}
