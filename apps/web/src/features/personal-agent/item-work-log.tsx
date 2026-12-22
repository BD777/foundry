import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { QuestionProse } from "../../components/conversation/question-fields";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { CompactTime } from "../../components/ui/compact-time";
import { continuationTitle } from "../../components/conversation/turn-source";
import type { AssistantLine } from "./assistant-model";

/**
 * Turns a conversation ran on Foundry facts without telling the person
 * (PA-36), folded into one row: how many, and when the last one ran; opened,
 * each fact (a helper's report shows its final answer) and what the
 * conversation answered to it. The Assistant home folds a helper's report the same way
 * (PA-40), with its own summary and an action beside it.
 */
export function ItemWorkLog({
  action,
  lines,
  summary,
}: {
  /** Beside the summary, outside the disclosure (opens the helper). */
  action?: ReactNode;
  lines: readonly AssistantLine[];
  /** The summary line; default: how many facts. */
  summary?: ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const facts = lines.filter((line) => line.role === "person");
  const last = lines.at(-1);
  const log = (
    <Disclosure className="block min-w-0 text-ink-muted" data-item-work-log="">
      <DisclosureSummary className="text-xs text-ink-muted">
        <span>{summary ?? t("workLog.summary", { count: facts.length })}</span>
        {last?.at ? (
          <span className="ms-1.5 text-ink-faint">
            <CompactTime at={last.at} />
          </span>
        ) : null}
      </DisclosureSummary>
      <ol className="mt-2 grid min-w-0 gap-3 border-s border-line ps-3">
        {groupTurns(lines).map((turn) => {
          const report = turn.input.inputSource?.response?.trim();
          return (
            <li className="grid min-w-0 gap-1" key={turn.input.id}>
              {report ? null : (
                <p className="min-w-0 text-xs text-ink-faint wrap-anywhere">
                  {continuationTitle(turn.input.text) ?? t("workLog.fact")}
                </p>
              )}
              {report ? (
                <QuestionProse
                  clamp={6}
                  moreLabel={t("report.showMore")}
                  size="xs"
                >
                  {report}
                </QuestionProse>
              ) : null}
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
          );
        })}
      </ol>
    </Disclosure>
  );
  if (!action) return log;
  return (
    <div className="flex min-w-0 items-start gap-1.5 text-xs text-ink-muted">
      {log}
      <span aria-hidden="true" className="flex-none py-0.5 text-ink-faint">
        ·
      </span>
      <span className="flex-none py-0.5">{action}</span>
    </div>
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
