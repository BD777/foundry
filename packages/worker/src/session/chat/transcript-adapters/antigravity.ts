import { processLabels } from "@bd777/foundry-protocol";
import type {
  ModelRequestUsage,
  TranscriptMessage,
} from "@bd777/foundry-protocol";
import {
  count,
  json,
  record,
  string,
  type JSONRecord,
} from "../../../platform/json-values.js";

function stripUserRequestTags(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  return match ? match[1]!.trim() : raw.trim();
}

export function antigravityRequestUsage(
  envelope: JSONRecord,
): ModelRequestUsage | undefined {
  if (envelope.type !== "PLANNER_RESPONSE") return undefined;
  const uncached = count(envelope.input_tokens);
  const cacheReadTokens = count(envelope.cache_read_tokens);
  const cacheWriteTokens = count(envelope.cache_write_tokens);
  const outputTokens = count(envelope.output_tokens);
  const inputTokens = uncached + cacheReadTokens + cacheWriteTokens;
  if (inputTokens + outputTokens <= 0) return undefined;
  const step =
    typeof envelope.step_index === "number" ? envelope.step_index : 0;
  const model = string(envelope.model).trim();
  return {
    requestId: `agy_step_${step}`,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    ...(model ? { model } : {}),
  };
}

/** Parses one line of Antigravity's native `transcript.jsonl` into Foundry transcript messages. */
export function antigravityTranscriptRecord(
  envelope: JSONRecord,
  fallbackId: string,
): TranscriptMessage[] {
  const type = string(envelope.type);
  const stepIndex =
    typeof envelope.step_index === "number"
      ? `step-${envelope.step_index}`
      : "";
  const id = stepIndex || fallbackId;
  const at = string(envelope.created_at);
  const stamp =
    at && Number.isFinite(Date.parse(at))
      ? new Date(Date.parse(at)).toISOString()
      : undefined;

  if (type === "USER_INPUT") {
    const source = string(envelope.source);
    if (source && source !== "USER_EXPLICIT") return [];
    const text = stripUserRequestTags(string(envelope.content));
    if (!text) return [];
    return [
      { id: `${id}:user`, kind: "user", text, ...(stamp ? { at: stamp } : {}) },
    ];
  }

  if (type === "PLANNER_RESPONSE") {
    const out: TranscriptMessage[] = [];
    const thinking = string(envelope.thinking).trim();
    if (thinking) {
      out.push({
        id: `${id}:thinking`,
        kind: "reasoning",
        text: thinking,
        title: processLabels.thought,
        status: "completed",
        ...(stamp ? { at: stamp } : {}),
      });
    }
    const content = string(envelope.content).trim();
    if (content) {
      out.push({
        id: `${id}:assistant`,
        kind: "assistant",
        text: content,
        ...(stamp ? { at: stamp } : {}),
      });
    }
    if (Array.isArray(envelope.tool_calls)) {
      for (const [idx, rawCall] of envelope.tool_calls.entries()) {
        const call = record(rawCall);
        const name = string(call.name);
        if (!name) continue;
        const args = call.args
          ? `\n\n\`\`\`json\n${json(call.args)}\n\`\`\``
          : "";
        out.push({
          id: `${id}:tool:${idx}`,
          callId: `${id}:tool:${idx}`,
          kind: "tool",
          title: name,
          text: `${name}${args}`,
          status: "completed",
          ...(stamp ? { at: stamp } : {}),
        });
      }
    }
    return out;
  }

  return [];
}
