import type {
  AgentSessionInputSource,
  PersonalAgentHomeReport,
  PersonalAgentItem,
  PersonalAgentItemEvent,
} from "@bd777/foundry-protocol";
import type { ItemReportView } from "./item-report-message";

/**
 * Reports (PA-36): what an item's conversation told the person, from the
 * item's report events, each naming where it went and the turn that made it
 * (session and input ids joined by a colon: the id of that turn's input line).
 */
export function itemReportsOf(
  item: Pick<PersonalAgentItem, "id" | "text">,
  events: readonly PersonalAgentItemEvent[] | undefined,
): ItemReportView[] {
  const reports: ItemReportView[] = [];
  for (const event of events ?? []) {
    if (event.kind !== "report" || !event.detail?.note) continue;
    const { note, refs, sessionId, inputId, deliveredTo } = event.detail;
    reports.push({
      id: event.id,
      itemId: item.id,
      itemTitle: item.text,
      at: event.at,
      note,
      ...(refs?.length ? { refs } : {}),
      ...(deliveredTo ? { deliveredTo } : {}),
      ...(sessionId && inputId ? { turn: `${sessionId}:${inputId}` } : {}),
    });
  }
  return reports;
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
 * Whether a turn's input is a fact rather than the person: anything another
 * session, a schedule, a channel or Foundry started (a brief or steer from
 * the main conversation, a helper's report, a notice), except a notice that
 * relays the person's own words. An input with no source is the person's.
 */
export function isFactInput(
  source: AgentSessionInputSource | undefined,
): boolean {
  if (!source || source.kind === "person") return false;
  return !(
    source.kind === "foundry_notice" &&
    personWordsNotices.has(source.noticeKind ?? "")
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
 * consecutive turns started by a Foundry fact becomes one work log; what
 * such a turn reported stays outside it, as its only visible output. The
 * person's turns stay as they are, and so does a turn still being written.
 * Decided from the input's structured source only.
 */
export function foldFactTurns<T extends FoldableLine>(
  lines: readonly T[],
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

/**
 * The turns of an item's conversation the person started: their replies are
 * shown, so a report such a turn made is already said there (PA-36).
 */
export function personTurns(lines: readonly FoldableLine[]): Set<string> {
  return new Set(
    lines
      .filter(
        (line) => line.role === "person" && !isFactInput(line.inputSource),
      )
      .map((line) => line.id),
  );
}
