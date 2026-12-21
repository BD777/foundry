import type {
  AgentSessionInputSource,
  PersonalAgentHomeReport,
  PersonalAgentItem,
  PersonalAgentItemEvent,
} from "@bd777/foundry-protocol";
import type { ItemReportView } from "./item-report-message";

/**
 * Reports (PA-36): what an item's conversation told the person, from the
 * item's report events. Each also names the turn that made it, so the
 * conversation knows which of its fact turns spoke to the person.
 */
export function itemReportsOf(
  item: Pick<PersonalAgentItem, "id" | "text">,
  events: readonly PersonalAgentItemEvent[] | undefined,
): { reports: ItemReportView[]; reportedTurns: Set<string> } {
  const reports: ItemReportView[] = [];
  const reportedTurns = new Set<string>();
  for (const event of events ?? []) {
    if (event.kind !== "report" || !event.detail?.note) continue;
    const { note, refs, sessionId, inputId } = event.detail;
    reports.push({
      id: event.id,
      itemId: item.id,
      itemTitle: item.text,
      at: event.at,
      note,
      ...(refs?.length ? { refs } : {}),
    });
    if (sessionId && inputId) reportedTurns.add(`${sessionId}:${inputId}`);
  }
  return { reports, reportedTurns };
}

/** The home's reports as the conversation shows them. */
export function homeReportViews(
  reports: readonly PersonalAgentHomeReport[] | undefined,
): ItemReportView[] {
  return (reports ?? []).map((report) => ({
    id: report.id,
    itemId: report.itemId,
    itemTitle: report.itemTitle,
    at: report.at,
    note: report.note,
    ...(report.refs?.length ? { refs: report.refs } : {}),
    ...(report.replies?.length ? { replies: report.replies } : {}),
  }));
}

/** Notices that relay the person's own words: their turns are the person's. */
const personWordsNotices = new Set(["question_answer", "decision_note"]);

/**
 * Whether a turn's input is a Foundry fact rather than the person: a
 * helper's turn-end report or a Foundry notice (idle facts, a linked chat's
 * turns, operations), but not one that relays the person's own words.
 */
export function isFactInput(
  source: AgentSessionInputSource | undefined,
): boolean {
  if (!source) return false;
  if (source.kind === "child_report") return true;
  return (
    source.kind === "foundry_notice" &&
    !personWordsNotices.has(source.noticeKind ?? "")
  );
}

interface FoldableLine {
  id: string;
  role: "person" | "assistant";
  inputSource?: AgentSessionInputSource;
  streaming?: boolean;
  startsConversation?: string;
}

/**
 * An item's conversation with its fact turns folded (PA-36): each run of
 * consecutive turns started by a Foundry fact that made no report becomes
 * one work log, the person's turns and the turns that reported stay as they
 * are. A turn still being written stays out of the fold. Decided from the
 * input's structured source and the report's recorded turn only.
 */
export function foldFactTurns<T extends FoldableLine>(
  lines: readonly T[],
  reportedTurns: ReadonlySet<string>,
): Array<{ line: T } | { worklog: T[] }> {
  const turns: T[][] = [];
  for (const line of lines) {
    if (line.role === "person" || turns.length === 0) turns.push([line]);
    else turns[turns.length - 1]!.push(line);
  }
  const out: Array<{ line: T } | { worklog: T[] }> = [];
  let log: T[] | undefined;
  for (const turn of turns) {
    const input = turn[0]!;
    const folds =
      input.role === "person" &&
      isFactInput(input.inputSource) &&
      !reportedTurns.has(input.id) &&
      !turn.some((line) => line.streaming) &&
      !input.startsConversation;
    if (folds) {
      if (log) log.push(...turn);
      else {
        log = [...turn];
        out.push({ worklog: log });
      }
      continue;
    }
    log = undefined;
    for (const line of turn) out.push({ line });
  }
  return out;
}
