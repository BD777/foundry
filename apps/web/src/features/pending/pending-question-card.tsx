import { DocumentRefs } from "../../components/workspace/document-refs";
import { TurnReplyLink } from "../../components/conversation/turn-reply-link";
import { Quote } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PendingItem, PendingOrigin } from "../../api";
import { PendingCardHeader } from "./pending-card-frame";
import { Badge } from "../../components/ui/badge";
import { Alert } from "../../components/ui/alert";
import { ClampedText } from "../../components/ui/clamped-text";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import {
  QuestionBackground,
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
  const status = item.approval
    ? t("item.approvalStatus")
    : item.handler !== "assistant" && item.handedReason === "assistant"
      ? t("item.handedStatus")
      : undefined;
  return (
    <PendingCardHeader
      title={title || requester}
      titleId={titleId}
      status={
        item.state === "open" && status ? (
          <Badge dot={false} size="xs" tone="warn">
            {status}
          </Badge>
        ) : null
      }
    />
  );
}

export function PendingQuestionContent({
  children,
  compact,
  item,
  meta,
  structured = false,
}: {
  children: ReactNode;
  compact: boolean;
  item: PendingItem;
  meta: ReactNode;
  structured?: boolean;
}) {
  const { t } = useTranslation("pending");
  const ask = pendingQuestionPrompt(item);
  const summary = structured ? "" : pendingQuestionSummary(item, t);
  const native =
    item.source === "question" &&
    Boolean(item.messageId || item.questions?.length);
  const note = item.note?.trim();
  const handover = note && !textContains(ask, note) ? note : undefined;
  const background = Array.from(
    new Set(
      [
        structured ? "" : item.questionDetails?.background,
        item.context === item.itemText ? "" : item.context,
        native ? undefined : handover,
      ]
        .map((text) => text?.trim())
        .filter((text): text is string =>
          Boolean(text && !textContains(ask, text)),
        ),
    ),
  ).join("\n\n");
  const details = background ? (
    <QuestionBackground className={structured ? "mx-3 sm:mx-4" : undefined}>
      {background}
    </QuestionBackground>
  ) : null;
  const refs =
    item.refs?.length || (item.askedInputId && item.sessionId) ? (
      <>
        {item.refs?.length ? (
          <DocumentRefs
            className={structured ? "mx-3 sm:mx-4" : undefined}
            refs={item.refs}
          />
        ) : null}
        {item.askedInputId && item.sessionId ? (
          <TurnReplyLink
            className={structured ? "mx-3 sm:mx-4" : undefined}
            inputId={item.askedInputId}
            sessionId={item.sessionId}
          />
        ) : null}
      </>
    ) : null;
  return (
    <div
      className={
        structured
          ? "grid min-w-0 gap-2.5"
          : "grid min-w-0 gap-2.5 px-3 pb-3 sm:px-4"
      }
    >
      {item.state === "open" &&
      item.resolutionReason === "answer_delivery_failed" ? (
        <Alert
          title={t("item.answerDeliveryFailed")}
          details={item.resolutionDetail}
          tone="error"
        />
      ) : null}
      {!structured ? (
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
      {item.approval && item.detail && !structured ? (
        <Disclosure>
          <DisclosureSummary>{t("item.inboxDetail")}</DisclosureSummary>
          <QuestionProse
            clamp={4}
            className="fdy-pending-item-approval"
            tone="ink"
          >
            {item.detail}
          </QuestionProse>
        </Disclosure>
      ) : null}
      {summary ? <div className="text-xs text-ink-muted">{summary}</div> : null}
      {native && handover ? (
        <div className={structured ? "px-3 sm:px-4" : undefined}>
          <QuestionProse clamp={2} size="xs" tone="ink">
            {handover}
          </QuestionProse>
        </div>
      ) : null}
      {structured ? details : null}
      {structured ? refs : null}
      {children}
      {structured ? null : details}
      {structured ? null : refs}
      {item.origin || meta ? (
        <div
          className={
            structured
              ? "grid min-w-0 gap-1 px-3 pb-2 sm:px-4"
              : "grid min-w-0 gap-1"
          }
        >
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
