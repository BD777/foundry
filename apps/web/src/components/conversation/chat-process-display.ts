import { diffLines } from "diff";
import { i18n } from "../../i18n";
import type { ConversationToolFrame } from "./conversation-types";
import {
  completedProcessLabelKey,
  displayProcessDetail,
  displayProcessLabel,
  isInProgressProcessLabel,
  isProcessLabel,
  processLabelKey,
  processLabelText,
  type ProcessLabelKey,
} from "../../lib/process-labels";
import { heartbeatProcessLabelKeys } from "@bd777/foundry-protocol";

export interface ProcessDisplayItem {
  id?: string;
  kind?: string;
  callId?: string;
  status?: "running" | "completed" | "failed";
  detail: string;
  title: string;
  /** Screenshots the step's tool produced (DEV-075). */
  frames?: ConversationToolFrame[];
}

export interface ProcessDisplayRow extends ProcessDisplayItem {
  snippet: string;
  /** Set when the title is a worker-recorded label; the title is then translated. */
  labelKey?: ProcessLabelKey;
}

export interface CompactProcessToolDetail {
  content: string;
  label: string;
}

type ProcessSummaryPhrase =
  | "readFiles"
  | "ranCommands"
  | "searched"
  | "editedFiles"
  | "calledTools"
  | "thought";

export function plainProcessLine(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return (
    value
      .replace(/<image\b[^>]*>/gi, i18n.t("conversation:process.imageAttached"))
      .replace(/[`*_>#]/g, " ")
      .replace(/^\s*[-+]\s+/, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

/**
 * Rewrites an in-progress title into result language. A worker-recorded
 * label becomes its completed label in the viewer's language; an
 * agent-provided title stays in the language the agent wrote it in.
 */
export function completedProcessTitle(title: string): string {
  const trimmed = title.trim();
  const key = processLabelKey(trimmed);
  if (key) return processLabelText(completedProcessLabelKey(key));
  // i18n-ignore: rewrites agent-provided titles, which are data
  const exactTitles: Record<string, string> = {
    // i18n-ignore: agent-provided title
    正在运行: "已运行",
    // i18n-ignore: agent-provided title
    处理中: "已处理",
    "Working…": "Processed",
  };
  const exact = exactTitles[trimmed];
  if (exact) {
    return exact;
  }
  // i18n-ignore: matches agent-provided titles
  if (trimmed.startsWith("正在")) {
    // i18n-ignore: rewrites an agent-provided title
    return `已${trimmed.slice(2)}`;
  }
  const englishPrefixes: Array<[RegExp, string]> = [
    [/^Running\b/i, "Ran"],
    [/^Using\b/i, "Used"],
    [/^Reading\b/i, "Read"],
    [/^Searching\b/i, "Searched"],
    [/^Editing\b/i, "Edited"],
    [/^Loading\b/i, "Loaded"],
  ];
  for (const [pattern, replacement] of englishPrefixes) {
    if (pattern.test(trimmed)) {
      return trimmed.replace(pattern, replacement);
    }
  }
  return trimmed;
}

/** Whether a step is still going; a finished one never shows as running. */
export function isProcessRowRunning(row: ProcessDisplayItem): boolean {
  if (row.status) return row.status === "running";
  return (
    isInProgressTitle(row.title) ||
    isProcessLabel(
      row.title,
      "requestingModel",
      "compactingContext",
      "runningHook",
      "reviewingApproval",
      "rateLimited",
      "waitingBackgroundTasks",
    )
  );
}

function isInProgressTitle(title: string): boolean {
  const key = processLabelKey(title);
  if (key) return isInProgressProcessLabel(key);
  return /^(?:正在|处理中|Working\b|Running\b|Using\b|Reading\b|Searching\b|Editing\b|Loading\b)/i.test(
    title.trim(),
  );
}

function processIdentity(item: ProcessDisplayItem): string {
  return `${completedProcessTitle(item.title).toLowerCase()}\u0000${plainProcessLine(item.detail).toLowerCase()}`;
}

function stripEmptyDetailSections(detail: string): string {
  return detail
    .replace(
      /(^|\n{2,})(?:Arguments|Input|Result|Output)\s*\n+```(?:json)?\s*(?:\{\}|\[\]|null)?\s*```(?=\n{2,}|$)/gi,
      "$1",
    )
    .replace(
      /(^|\n{2,})```(?:json)?\s*(?:\{\}|\[\]|null)?\s*```(?=\n{2,}|$)/gi,
      "$1",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function detailAfterSnippet(detail: string, snippet: string): string {
  if (!snippet) {
    return detail.trim();
  }
  const lines = detail.split(/\r?\n/);
  const firstContentLine = lines.findIndex((line) => line.trim().length > 0);
  if (firstContentLine < 0) {
    return "";
  }
  return lines
    .slice(firstContentLine + 1)
    .join("\n")
    .trim();
}

function plainCodeBlockContent(value: string): string {
  return value
    .replace(/```[\w-]*\s*\n?/g, "")
    .replace(/```/g, "")
    .trim();
}

function firstFencedJSON(value: string): Record<string, unknown> | undefined {
  const match = value.match(/```json\s*([\s\S]*?)```/i);
  const source = match?.[1]?.trim();
  if (!source) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(source) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface ProcessToolDiff {
  added: number;
  removed: number;
}

const endingInNewline = (value: string) =>
  value === "" || value.endsWith("\n") ? value : `${value}\n`;

function lineChanges(before: string, after: string): ProcessToolDiff {
  let added = 0;
  let removed = 0;
  for (const part of diffLines(
    endingInNewline(before),
    endingInNewline(after),
  )) {
    if (part.added) added += part.count ?? 0;
    if (part.removed) removed += part.count ?? 0;
  }
  return { added, removed };
}

/**
 * Lines an editing tool call adds and removes, read from its recorded input:
 * a single replacement (old and new text), a list of them, or a whole new
 * file. Any other tool, or an input of another shape, has no diff.
 */
export function processToolDiff(
  item: ProcessDisplayRow,
): ProcessToolDiff | undefined {
  if (item.kind !== "tool" || !item.detail) return undefined;
  const input = firstFencedJSON(detailAfterSnippet(item.detail, item.snippet));
  if (!input) return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const replacement = (value: unknown): ProcessToolDiff | undefined => {
    const entry = value as Record<string, unknown> | undefined;
    const before = text(entry?.old_string);
    const after = text(entry?.new_string);
    return before === null || after === null
      ? undefined
      : lineChanges(before, after);
  };
  const edits = Array.isArray(input.edits)
    ? input.edits.map(replacement)
    : undefined;
  if (edits?.length && edits.every(Boolean)) {
    return edits.reduce<ProcessToolDiff>(
      (sum, edit) => ({
        added: sum.added + edit!.added,
        removed: sum.removed + edit!.removed,
      }),
      { added: 0, removed: 0 },
    );
  }
  const single = replacement(input);
  if (single) return single;
  const created = text(input.content);
  return created !== null && text(input.file_path) !== null
    ? lineChanges("", created)
    : undefined;
}

export function compactProcessToolDetail(
  item: ProcessDisplayRow,
): CompactProcessToolDetail | undefined {
  if (!item.detail) {
    return undefined;
  }
  const title = item.title.toLowerCase();
  const key = item.labelKey ?? processLabelKey(item.title);
  // Without a label key the title is agent-provided, in either language.
  const isCommand = key
    ? key === "runningCommand" || key === "ranCommand"
    : // i18n-ignore: matches agent-provided titles
      /命令|command|\bran\b/.test(title);
  const isTool = key
    ? key === "usingTool" || key === "usedTool" || key === "toolFailed"
    : // i18n-ignore: matches agent-provided titles
      /工具|tool/.test(title);
  if (!isCommand && !isTool) {
    return undefined;
  }

  const body = detailAfterSnippet(item.detail, item.snippet);
  if (isCommand) {
    const output = plainCodeBlockContent(body);
    return {
      content: `$ ${item.snippet}${output ? `\n\n${output}` : ""}`,
      // i18n-ignore: tool kind name, same in every language
      label: "Shell",
    };
  }

  const toolInput = firstFencedJSON(body);
  const command = [toolInput?.command, toolInput?.cmd].find(
    (value): value is string =>
      typeof value === "string" && value.trim() !== "",
  );
  const shellTool = /^(?:bash|shell|exec|command)$/i.test(item.snippet);
  if (command) {
    return {
      content: `$ ${command.trim()}`,
      // i18n-ignore: tool kind name, same in every language
      label: shellTool ? "Shell" : item.snippet,
    };
  }
  const content = plainCodeBlockContent(body);
  if (!content) {
    return undefined;
  }
  return {
    content,
    label: shellTool
      ? // i18n-ignore: tool kind name, same in every language
        "Shell"
      : item.snippet || i18n.t("conversation:process.tool"),
  };
}

/**
 * The name a running tool call goes by: the tool's (Claude's detail starts
 * with it), or "the command" for a command step.
 */
export function processToolName(title: string, detail: string): string {
  const key = processLabelKey(title.trim());
  if (key === "runningCommand" || key === "ranCommand")
    return i18n.t("conversation:steer.command");
  return (
    plainProcessLine(displayProcessDetail(detail)) ||
    i18n.t("conversation:process.tool")
  );
}

/**
 * One line for what a tool call runs: the tool and the description its
 * input gives, else its command's first line.
 */
export function processActivityLine(title: string, detail: string): string {
  const shown = displayProcessDetail(detail);
  const name = plainProcessLine(shown);
  const input = firstFencedJSON(detail);
  const said = [input?.description, input?.command, input?.cmd].find(
    (value): value is string =>
      typeof value === "string" && value.trim() !== "",
  );
  const key = processLabelKey(title.trim());
  if (!said || key === "runningCommand") return name;
  const line = said.trim().split(/\r?\n/)[0]!;
  return name && name !== line ? `${name} · ${line}` : line;
}

/** The time limit a tool call's input sets (Claude's Bash `timeout`, ms). */
export function processToolLimitMs(detail: string): number | undefined {
  const timeout = firstFencedJSON(detail)?.timeout;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
    ? timeout
    : undefined;
}

function hasMeaningfulDetail(detail: string, snippet: string): boolean {
  const remainder = detailAfterSnippet(detail, snippet)
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .replace(/^(?:Arguments|Input|Result|Output)\s*$/gim, "")
    .trim();
  return Boolean(
    remainder && !/^(?:\{\}|\[\]|null|undefined)$/i.test(remainder),
  );
}

/**
 * Collapses matching start/completion lifecycle events into one display row.
 * Completed turns also rewrite any orphaned in-progress labels to result language.
 */
export function processDisplayRows(
  items: ProcessDisplayItem[] | undefined,
  streaming: boolean,
): ProcessDisplayRow[] {
  if (!items) {
    return [];
  }
  const compacted: ProcessDisplayItem[] = [];
  const pending = new Map<string, number[]>();
  const identities = new Map<string, number>();
  let previous: ProcessDisplayItem | undefined;

  for (const item of items) {
    // Status heartbeats are notifications, not separate tool executions.
    const duplicateStatus =
      isProcessLabel(item.title, ...heartbeatProcessLabelKeys) &&
      previous?.title.trim() === item.title.trim() &&
      previous.detail.trim() === item.detail.trim();
    previous = item;
    if (duplicateStatus) {
      continue;
    }
    // Typed provider identities take precedence over legacy title matching.
    const identity = item.callId
      ? `call:${item.callId}`
      : item.status && item.id
        ? `item:${item.id}`
        : undefined;
    if (identity) {
      const index = identities.get(identity);
      if (index !== undefined) {
        const prior = compacted[index]!;
        compacted[index] = {
          ...item,
          id: prior.id,
          ...((item.frames ?? prior.frames)
            ? { frames: item.frames ?? prior.frames }
            : {}),
          detail:
            item.callId && prior.id !== item.id && prior.detail !== item.detail
              ? `${prior.detail}\n\nOutput\n\n${item.detail}`
              : item.detail,
        };
      } else {
        identities.set(identity, compacted.length);
        compacted.push(item);
      }
      continue;
    }
    const key = processIdentity(item);
    if (isInProgressTitle(item.title)) {
      const index = compacted.push(item) - 1;
      pending.set(key, [...(pending.get(key) ?? []), index]);
      continue;
    }
    const matches = pending.get(key);
    const pendingIndex = matches?.shift();
    if (pendingIndex !== undefined) {
      const prior = compacted[pendingIndex];
      compacted[pendingIndex] = prior?.id ? { ...item, id: prior.id } : item;
      if (matches?.length === 0) {
        pending.delete(key);
      }
      continue;
    }
    compacted.push(item);
  }

  return compacted.map((item, index) => {
    const shown = displayProcessDetail(item.detail);
    const snippet = plainProcessLine(shown);
    const detail = stripEmptyDetailSections(shown);
    const key = processLabelKey(item.title);
    const failed =
      item.status === "failed" ||
      key === "sessionFailed" ||
      key === "toolFailed";
    // An untyped step (a status heartbeat, a legacy label) has no completion
    // event of its own; a later step supersedes it. Typed steps keep their
    // own status, so parallel tool calls stay running.
    const finished =
      !streaming || (!item.status && index < compacted.length - 1);
    return {
      ...item,
      ...(streaming && finished ? { status: "completed" as const } : {}),
      detail: failed || hasMeaningfulDetail(detail, snippet) ? detail : "",
      snippet,
      ...(key
        ? { labelKey: finished ? completedProcessLabelKey(key) : key }
        : {}),
      title: finished
        ? completedProcessTitle(item.title)
        : displayProcessLabel(item.title.trim()),
    };
  });
}

const summaryPhraseByLabel: Partial<
  Record<ProcessLabelKey, ProcessSummaryPhrase>
> = {
  runningCommand: "ranCommands",
  ranCommand: "ranCommands",
  searching: "searched",
  searched: "searched",
  editingFile: "editedFiles",
  editedFile: "editedFiles",
  usingTool: "calledTools",
  usedTool: "calledTools",
  toolFailed: "calledTools",
  thinking: "thought",
  thought: "thought",
};

function summaryPhrase(
  row: ProcessDisplayRow,
): ProcessSummaryPhrase | undefined {
  if (row.labelKey) return summaryPhraseByLabel[row.labelKey];
  // Agent-provided titles, in either language.
  // i18n-ignore: matches agent-provided titles
  const normalized = completedProcessTitle(row.title).toLowerCase();
  // i18n-ignore: matches agent-provided titles
  if (/读取.*文件|read.*file/.test(normalized)) {
    return "readFiles";
  }
  // i18n-ignore: matches agent-provided titles
  if (/命令|command|\bran\b/.test(normalized)) {
    return "ranCommands";
  }
  // i18n-ignore: matches agent-provided titles
  if (/搜索|search/.test(normalized)) {
    return "searched";
  }
  // i18n-ignore: matches agent-provided titles
  if (/编辑.*文件|file change|edited.*file/.test(normalized)) {
    return "editedFiles";
  }
  // i18n-ignore: matches agent-provided titles
  if (/工具|tool/.test(normalized)) {
    return "calledTools";
  }
  // i18n-ignore: matches agent-provided titles
  if (/思考|reason/.test(normalized)) {
    return "thought";
  }
  return undefined;
}

export function processDisplaySummaryTitle(
  rows: ProcessDisplayRow[],
  fallbackTitle: string,
  streaming: boolean,
): string {
  if (streaming) {
    return (
      rows[rows.length - 1]?.title ||
      displayProcessLabel(fallbackTitle) ||
      i18n.t("conversation:process.running")
    );
  }
  const phrases: ProcessSummaryPhrase[] = [];
  for (const row of rows) {
    const phrase = summaryPhrase(row);
    if (phrase && !phrases.includes(phrase)) {
      phrases.push(phrase);
    }
  }
  const [first, second, third] = phrases;
  if (!first) {
    return (
      completedProcessTitle(fallbackTitle) ||
      i18n.t("conversation:process.processed")
    );
  }
  const initial = i18n.t(`conversation:process.summary.${first}.initial`);
  if (!second) {
    return initial;
  }
  const continuation = (phrase: ProcessSummaryPhrase) =>
    i18n.t(`conversation:process.summary.${phrase}.continuation`);
  return third
    ? i18n.t("conversation:process.summary.three", {
        first: initial,
        second: continuation(second),
        third: continuation(third),
      })
    : i18n.t("conversation:process.summary.two", {
        first: initial,
        second: continuation(second),
      });
}

export interface ProcessDisplaySummary {
  detail: string;
  iconTitle: string;
  iconLabelKey?: ProcessLabelKey;
  title: string;
  /**
   * The turn runs but its last step finished: a neutral "Working…" with the
   * turn's time, never that step's past-tense label with a spinner.
   */
  between?: boolean;
}

/** What a process group's one-line trigger shows. */
export function processDisplaySummary(
  processItems: ProcessDisplayRow[],
  fallbackTitle: string,
  streaming: boolean,
): ProcessDisplaySummary {
  const activeItem = processItems?.[processItems.length - 1];
  if (activeItem && streaming && !isProcessRowRunning(activeItem)) {
    const working = i18n.t("conversation:process.working");
    return { between: true, detail: "", iconTitle: working, title: working };
  }
  if (activeItem) {
    return {
      detail: activeItem.snippet,
      iconTitle: activeItem.title,
      iconLabelKey: activeItem.labelKey,
      title: processDisplaySummaryTitle(processItems, fallbackTitle, streaming),
    };
  }
  return {
    detail: "",
    iconTitle: fallbackTitle,
    iconLabelKey: processLabelKey(fallbackTitle),
    title: processDisplaySummaryTitle([], fallbackTitle, streaming),
  };
}
