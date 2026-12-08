import { Check, CornerDownLeft, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import type { QuestionChoice } from "../../components/conversation/question-fields";
import { Button } from "../../components/ui/button";

export interface PendingApprovalAction {
  key: string;
  label: string;
  positive?: boolean;
}

/**
 * The structured part of a reply to an item that carries native questions:
 * the answer and the choices it picked, as the question form sends them.
 */
export function nativeQuestionAnswer(
  hasQuestions: boolean,
  {
    text,
    indexes,
    custom,
  }: { text: string; indexes: number[]; custom?: string },
): [string[]?, { indexes: number[]; custom?: string }[]?] {
  return hasQuestions
    ? [[text], [{ indexes, custom: custom || undefined }]]
    : [];
}

/** An approval is answered with its action row, even when its one native question came with it. */
export function isApprovalCard(
  item: Pick<PendingItem, "approval" | "waitQuestion" | "questions">,
): boolean {
  return (
    item.approval === true &&
    !item.waitQuestion &&
    (item.questions?.length ?? 0) <= 1
  );
}

/** An approval item's answer options as actions: Approve is the positive one. */
export function approvalActionsFor(
  item: Pick<PendingItem, "options">,
  choices: readonly QuestionChoice[],
  t: (
    key: "item.connectorWrite.allow" | "item.connectorWrite.decline",
  ) => string,
): PendingApprovalAction[] {
  return choices.map((choice, index) => {
    const option = item.options?.[index];
    return {
      key: choice.value,
      label:
        option === "Approve"
          ? t("item.connectorWrite.allow")
          : option === "Deny"
            ? t("item.connectorWrite.decline")
            : choice.label,
      positive: option === "Approve",
    };
  });
}

/**
 * Every approval answers through this one action row: the positive action
 * first and primary, the others quiet, and, where the answer can carry one,
 * a way to deny with a reason that opens the reply input in place.
 */
export function PendingApprovalActions({
  actions,
  busy,
  onAction,
  onDenyWithReason,
  reasonOpen,
  sendingKey,
}: {
  actions: readonly PendingApprovalAction[];
  busy: boolean;
  onAction: (key: string) => void;
  onDenyWithReason?: () => void;
  reasonOpen?: boolean;
  sendingKey?: string;
}) {
  const { t } = useTranslation("pending");
  const { t: chat } = useTranslation("conversation");
  return (
    <div
      aria-label={t("item.options")}
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      role="group"
    >
      {actions.map(({ key, label, positive }) => {
        const Icon = positive ? Check : X;
        return (
          <Button
            data-busy={sendingKey === key ? "true" : undefined}
            disabled={busy}
            key={key}
            onClick={() => onAction(key)}
            size="sm"
            variant={positive ? "primary" : "ghost"}
          >
            <Icon aria-hidden="true" size={14} />
            {label}
          </Button>
        );
      })}
      {onDenyWithReason ? (
        <Button
          aria-expanded={reasonOpen}
          disabled={busy}
          onClick={onDenyWithReason}
          size="sm"
          variant="ghost"
        >
          <CornerDownLeft aria-hidden="true" size={14} />
          {chat("question.denyWithReason")}
        </Button>
      ) : null}
    </div>
  );
}

/** An approval item's action row, answering the way its native question does. */
export function PendingItemApprovalActions({
  busy,
  choices,
  hasQuestions,
  item,
  onAnswer,
  onDenyWithReason,
  reasonOpen,
  sendingKey,
}: {
  busy: boolean;
  choices: readonly QuestionChoice[];
  hasQuestions: boolean;
  item: Pick<PendingItem, "options">;
  onAnswer: (
    value: string,
    ...structured: ReturnType<typeof nativeQuestionAnswer>
  ) => void;
  onDenyWithReason: () => void;
  reasonOpen: boolean;
  sendingKey: string;
}) {
  const { t } = useTranslation("pending");
  return (
    <PendingApprovalActions
      actions={approvalActionsFor(item, choices, t)}
      busy={busy}
      onAction={(value) =>
        onAnswer(
          value,
          ...nativeQuestionAnswer(hasQuestions, {
            text: value,
            indexes: [choices.findIndex((choice) => choice.value === value)],
          }),
        )
      }
      onDenyWithReason={onDenyWithReason}
      reasonOpen={reasonOpen}
      sendingKey={sendingKey}
    />
  );
}
