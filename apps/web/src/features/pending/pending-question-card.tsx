import { Quote } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PendingItem, PendingOrigin } from "../../api";
import { ClampedText } from "../../components/ui/clamped-text";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import {
  QuestionProse,
  type QuestionChoice,
} from "../../components/conversation/question-fields";
import { pendingQuestionSummary } from "../../lib/pending-display";
import { clockTime } from "../../lib/time-format";
import { pendingOptionLabel, textContains } from "./pending-model";

export function PendingQuestionHeader({
  item,
  title,
  titleId,
}: {
  item: PendingItem;
  title?: string;
  titleId: string;
}) {
  const { t } = useTranslation("pending");
  const requester = item.conversationAssistant
    ? item.conversationAssistant.name || t("page.defaultAssistant")
    : item.sessionTitle || item.assistantName || t("page.defaultAssistant");
  const heading = title || requester;
  return (
    <div className="grid min-w-0 gap-0.5">
      <strong
        className="fdy-pending-item-title line-clamp-2 min-w-0 text-sm leading-snug font-semibold text-ink wrap-anywhere"
        id={titleId}
        title={heading}
      >
        {heading}
      </strong>
      {heading !== requester ? (
        <span
          className="fdy-pending-item-source min-w-0 truncate text-xs text-ink-muted"
          title={requester}
        >
          {requester}
        </span>
      ) : null}
    </div>
  );
}

export function PendingQuestionContent({
  children,
  compact,
  item,
  meta,
  showTopic = true,
  titleId,
  topic,
}: {
  children: ReactNode;
  compact: boolean;
  item: PendingItem;
  meta: ReactNode;
  showTopic?: boolean;
  titleId: string;
  topic: string;
}) {
  const { t } = useTranslation("pending");
  const ask = pendingQuestionPrompt(item);
  const questions = item.questions ?? [];
  const summary = pendingQuestionSummary(item, t);
  const heading =
    questions.length > 1
      ? summary
      : questions.length === 1
        ? questions[0]?.header?.trim()
        : topic;
  const native =
    item.source === "question" &&
    Boolean(item.messageId || item.questions?.length);
  const note = item.note?.trim();
  const handover = note && !textContains(ask, note) ? note : undefined;
  const background = Array.from(
    new Set(
      [
        item.questions?.length ? "" : item.questionDetails?.background,
        item.context === item.itemText ? "" : item.context,
        native ? undefined : handover,
      ]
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
          <PendingQuestionHeader
            item={item}
            title={heading}
            titleId={titleId}
          />
        ) : null}
        {!item.questions?.length ? (
          <QuestionProse
            clamp={3}
            className="fdy-pending-question-ask font-semibold"
            moreLabel={t("item.showQuestion")}
            size={compact ? "xs" : "sm"}
            tone="ink"
          >
            {ask}
          </QuestionProse>
        ) : null}
      </div>
      {item.approval && item.detail && !item.questions?.length ? (
        <QuestionProse
          clamp={4}
          className="fdy-pending-item-approval"
          tone="ink"
        >
          {item.detail}
        </QuestionProse>
      ) : null}
      {summary && (!showTopic || !questions.length) ? (
        <div className="text-xs text-ink-muted">{summary}</div>
      ) : null}
      {native && handover ? (
        <QuestionProse clamp={2} size="xs" tone="ink">
          {handover}
        </QuestionProse>
      ) : null}
      {!item.questions?.length ? children : null}
      {background ? (
        <QuestionProse
          clamp={2}
          className="fdy-pending-question-background"
          previewLabel={t("item.questionBackground")}
          size="xs"
        >
          {background}
        </QuestionProse>
      ) : null}
      {item.questions?.length ? children : null}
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
    </div>
  );
}

export function pendingQuestionPrompt(item: PendingItem): string {
  return item.itemWaitText ?? (item.excerpt.trim() || item.title);
}

export function pendingQuestionChoices(
  item: PendingItem,
  approvalLabel: (value: string) => string,
): QuestionChoice[] {
  if (item.waitQuestion) return waitQuestionChoices(item.waitQuestion);
  return (item.options ?? []).map((option, index) => ({
    label: item.approval ? approvalLabel(option) : pendingOptionLabel(option),
    value: item.source === "question" ? option : pendingOptionLabel(option),
    description: item.questionDetails?.descriptions?.[index],
    recommended: item.recommendation ? item.recommendation === option : false,
  }));
}

export function waitQuestionChoices(
  question: NonNullable<PendingItem["waitQuestion"]>,
): QuestionChoice[] {
  return (question.choices ?? []).map((choice, index) => ({
    ...choice,
    value: choice.label,
    recommended: question.recommended?.includes(index),
  }));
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
