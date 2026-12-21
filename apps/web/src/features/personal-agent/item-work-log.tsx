import { useTranslation } from "react-i18next";
import { QuestionProse } from "../../components/conversation/question-fields";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { CompactTime } from "../../components/ui/compact-time";
import { continuationTitle } from "../../components/conversation/turn-source";
import type { AssistantLine } from "./assistant-model";

/**
 * Turns an item's conversation ran on Foundry facts without telling the
 * person (PA-36), folded into one row: how many, and when the last one ran;
 * opened, each fact and what the conversation answered to it.
 */
export function ItemWorkLog({ lines }: { lines: readonly AssistantLine[] }) {
  const { t } = useTranslation("personalAgent");
  const facts = lines.filter((line) => line.role === "person");
  const last = lines.at(-1);
  return (
    <Disclosure className="block min-w-0 text-ink-muted" data-item-work-log="">
      <DisclosureSummary className="text-xs text-ink-muted">
        <span>{t("workLog.summary", { count: facts.length })}</span>
        {last?.at ? (
          <span className="ms-1.5 text-ink-faint">
            <CompactTime at={last.at} />
          </span>
        ) : null}
      </DisclosureSummary>
      <ol className="mt-2 grid min-w-0 gap-3 border-s border-line ps-3">
        {groupTurns(lines).map((turn) => (
          <li className="grid min-w-0 gap-1" key={turn.input.id}>
            <p className="min-w-0 text-xs text-ink-faint wrap-anywhere">
              {continuationTitle(turn.input.text) ?? t("workLog.fact")}
            </p>
            {turn.answers.map((answer) =>
              answer.text.trim() ? (
                <QuestionProse
                  clamp={6}
                  key={answer.id}
                  moreLabel={t("report.showMore")}
                  size="xs"
                >
                  {answer.text}
                </QuestionProse>
              ) : null,
            )}
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

function groupTurns(lines: readonly AssistantLine[]) {
  const turns: Array<{ input: AssistantLine; answers: AssistantLine[] }> = [];
  for (const line of lines) {
    if (line.role === "person" || turns.length === 0)
      turns.push({ input: line, answers: [] });
    else turns[turns.length - 1]!.answers.push(line);
  }
  return turns;
}
