import { questionRecommendation } from "./question-recommendation.js";
import type { AgentQuestion, TranscriptMessage } from "@bd777/foundry-protocol";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function paragraphs(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part?.trim()).join("\n\n");
}

const yes = "Yes";
const no = "No";

/** Builds the standard fallback markdown text alongside structured question cards. */
export function questionCardMessage(
  itemId: string,
  questions: AgentQuestion[],
  preamble?: string,
): TranscriptMessage {
  const fallback = questions
    .map((question) =>
      [
        question.title,
        ...(question.options ?? []).map((option, index) => {
          const description = question.descriptions?.[index];
          return `- ${option}${description ? ` — ${description}` : ""}`;
        }),
      ].join("\n"),
    )
    .join("\n\n");
  return {
    id: itemId,
    kind: "assistant",
    text: paragraphs(preamble, fallback),
    questions,
  };
}

interface ParsedField {
  name: string;
  schema: Record<string, unknown>;
  required: boolean;
  title: string;
  description: string;
  header: string;
  options?: string[];
  values?: unknown[];
  multiSelect?: boolean;
  encode: (answer: string) => unknown;
}

function parseField(
  name: string,
  schema: Record<string, unknown>,
  required: boolean,
): ParsedField | undefined {
  const title = text(schema.title) || text(schema.description) || name;
  const description =
    text(schema.title) && text(schema.description)
      ? text(schema.description)
      : "";
  const header = name.slice(0, 12);
  const choices = (values: unknown[], labels?: unknown[]) => {
    const options = values.map((value, index) =>
      text(labels?.[index]) ? text(labels![index]) : String(value),
    );
    return {
      options,
      values,
      encode: (answer: string) => {
        const picked = answer
          .split(", ")
          .map((part) => values[options.indexOf(part)])
          .filter((value) => value !== undefined);
        return schema.type === "array" ? picked : picked[0];
      },
    };
  };
  let options: string[] | undefined;
  let values: unknown[] | undefined;
  let encode: (answer: string) => unknown = (answer) => answer;
  const oneOf = records(schema.oneOf ?? schema.anyOf);
  const items = record(schema.items);
  if (Array.isArray(schema.enum)) {
    ({ options, values, encode } = choices(
      schema.enum,
      schema.enumNames as unknown[] | undefined,
    ));
  } else if (oneOf.length && oneOf.every((entry) => "const" in entry)) {
    ({ options, values, encode } = choices(
      oneOf.map((entry) => entry.const),
      oneOf.map((entry) => entry.title),
    ));
  } else if (schema.type === "array") {
    const itemChoices = records(items.anyOf ?? items.oneOf);
    if (Array.isArray(items.enum))
      ({ options, values, encode } = choices(items.enum));
    else if (
      itemChoices.length &&
      itemChoices.every((entry) => "const" in entry)
    )
      ({ options, values, encode } = choices(
        itemChoices.map((entry) => entry.const),
        itemChoices.map((entry) => entry.title),
      ));
    else return undefined;
  } else if (schema.type === "boolean") {
    options = [yes, no];
    values = [true, false];
    encode = (answer) =>
      answer === yes ? true : answer === no ? false : undefined;
  } else if (schema.type === "number" || schema.type === "integer") {
    encode = (answer) => {
      const number = Number(answer);
      return Number.isFinite(number) &&
        (schema.type === "number" || Number.isInteger(number))
        ? number
        : undefined;
    };
  } else if (schema.type !== "string") {
    return undefined;
  }
  return {
    name,
    schema,
    required,
    title,
    description,
    header,
    options,
    values,
    multiSelect: schema.type === "array",
    encode,
  };
}

/**
 * Recognizes a paired write-in ("Other") string property emitted immediately
 * after a multiple-choice property (e.g. ACP ask_question `q1` + `q1_other` /
 * `q1_write_in` / `question_0_write_in`). Collapsing them lets the person pick
 * an option or type a custom reply in one Foundry question card row.
 */
function isPairedWriteIn(choice: ParsedField, candidate: ParsedField): boolean {
  if (!choice.options?.length || candidate.options?.length) return false;
  if (candidate.required || candidate.schema.type !== "string") return false;
  const suffix = /(?:^|[_-])(?:write[_-]?in|other|custom)$/i;
  if (suffix.test(candidate.name)) {
    const baseChoice = choice.name.replace(
      /(?:[_-](?:select|choice|options?))$/i,
      "",
    );
    const baseCandidate = candidate.name.replace(suffix, "");
    if (
      !baseCandidate ||
      baseCandidate === baseChoice ||
      baseCandidate === choice.name
    )
      return true;
  }
  if (/write[- ]?in|custom answer|other\b/i.test(candidate.title)) return true;
  return false;
}

export interface ElicitationFormCard {
  questions: AgentQuestion[];
  /** Encodes the person's answers (by question index) into an elicitation result. */
  encodeAnswers(answers: string[]): {
    action: "accept" | "decline";
    content?: Record<string, unknown>;
  };
}

/**
 * Converts a standard MCP/ACP JSON-Schema elicitation form into Foundry
 * `AgentQuestion[]` and a matching answer encoder. Returns undefined when the
 * schema contains unsupported field types or no properties.
 */
export function parseElicitationForm(
  requestedSchema: unknown,
): ElicitationFormCard | undefined {
  const schema = record(requestedSchema);
  const properties = Object.entries(record(schema.properties));
  if (!properties.length) return undefined;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.map(String) : [],
  );
  const rawFields = properties.map(([name, field]) =>
    parseField(name, record(field), required.has(name)),
  );
  if (rawFields.some((field) => !field)) return undefined;
  const parsed = rawFields as ParsedField[];

  const entries: Array<{ field: ParsedField; writeIn?: ParsedField }> = [];
  for (let i = 0; i < parsed.length; i++) {
    const field = parsed[i]!;
    const next = parsed[i + 1];
    if (next && isPairedWriteIn(field, next)) {
      entries.push({ field, writeIn: next });
      i++;
    } else {
      entries.push({ field });
    }
  }

  const questions: AgentQuestion[] = entries.map(({ field }) => ({
    title: field.title,
    header: field.header,
    ...(field.options?.length
      ? {
          options: field.options,
          unranked: true,
          ...questionRecommendation(field.options[0]),
          ...(field.multiSelect ? { multiSelect: true } : {}),
        }
      : {}),
    ...(field.description ? { detail: field.description } : {}),
  }));

  return {
    questions,
    encodeAnswers(answers: string[]) {
      const content: Record<string, unknown> = {};
      for (const [index, entry] of entries.entries()) {
        const answer = answers[index]?.trim() ?? "";
        if (!answer) {
          if (entry.field.required) return { action: "decline" };
          continue;
        }
        const encoded = entry.field.encode(answer);
        const matched =
          encoded !== undefined &&
          (!Array.isArray(encoded) || encoded.length > 0);
        if (matched) {
          content[entry.field.name] = encoded;
          continue;
        }
        // Custom text typed for a choice question with a paired write-in field.
        if (entry.writeIn) {
          content[entry.writeIn.name] = answer;
          // If the choice field is required and offers an explicit "other" sentinel, set it too.
          if (entry.field.required && entry.field.values?.length) {
            const otherIdx = entry.field.values.findIndex(
              (v) =>
                typeof v === "string" && /^other|write[_-]?in|custom$/i.test(v),
            );
            if (otherIdx >= 0) {
              const sentinel = entry.field.values[otherIdx];
              content[entry.field.name] = entry.field.multiSelect
                ? [sentinel]
                : sentinel;
            }
          }
          continue;
        }
        // Multi-select with mixed preset options + custom write-in not possible without write-in field.
        if (entry.field.required) return { action: "decline" };
      }
      return { action: "accept", content };
    },
  };
}
