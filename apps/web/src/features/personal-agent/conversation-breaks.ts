import type { ConversationBreak } from "@bd777/foundry-protocol";
import type { TFunction } from "i18next";
import type { ConversationContextStart } from "../../components/conversation/conversation-types";
import { formatTokenCount } from "../../components/conversation/turn-usage";
import { formatDuration } from "../../lib/format";
import { clockTime } from "../../lib/time-format";

/** Why the conversation went on in a fresh context, in a few words. */
export function breakReasonText(
  entry: ConversationBreak | undefined,
  t: TFunction<"personalAgent">,
): string {
  switch (entry?.reason) {
    case "idle":
      return t("conversation.contextStart.idle", {
        duration: formatDuration((entry.idleSeconds ?? 0) * 1000),
      });
    case "context_full":
      return t("conversation.contextStart.contextFull", {
        tokens: formatTokenCount(entry.contextTokens ?? 0),
      });
    case "assistant":
      return t("conversation.contextStart.assistant");
    case "person":
      return t("conversation.contextStart.person");
    case "model_changed":
      return t("conversation.contextStart.modelChanged");
    case "restarted":
      return t("conversation.contextStart.restarted");
  }
  return t("conversation.contextStart.unknown");
}

/**
 * What a fresh-context divider says (DEV-336): why and when beside its
 * title, and, opened, what carried over, the rule and the assistant's
 * handoff note. A break without a record (one before DEV-336) still marks
 * where a new session began.
 */
export function contextStartOf(
  entry: ConversationBreak | undefined,
  t: TFunction<"personalAgent">,
): ConversationContextStart {
  const reason = breakReasonText(entry, t);
  const when = entry?.at ? clockTime(entry.at, { date: "short" }) : "";
  const details: { label: string; value: string }[] = [
    { label: t("conversation.contextStart.reason"), value: reason },
  ];
  if (when)
    details.push({
      label: t("conversation.contextStart.started"),
      value: when,
    });
  if (entry?.contextTokens)
    details.push({
      label: t("conversation.contextStart.previousSize"),
      value: `${formatTokenCount(entry.contextTokens)} tokens`,
    });
  // A break from before DEV-336 has no record and carried nothing over.
  if (entry)
    details.push({
      label: t("conversation.contextStart.carried"),
      value: t("conversation.contextStart.carriedValue"),
    });
  details.push(
    {
      label: t("conversation.contextStart.history"),
      value: t("conversation.contextStart.historyValue"),
    },
    {
      label: t("conversation.contextStart.rule"),
      value: t("conversation.contextStart.ruleValue"),
    },
  );
  return {
    facts: [reason, when].filter(Boolean).join(" · "),
    details,
    ...(entry?.note?.trim()
      ? {
          note: {
            label: t("conversation.contextStart.note"),
            text: entry.note.trim(),
          },
        }
      : {}),
    toggleLabel: t("conversation.contextStart.toggle"),
  };
}
