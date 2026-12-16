import { useMemo, useRef } from "react";
import type { ChatMessageItem } from "./conversation-types";

/** How deep a message's own values are compared (its handoffs' fields). */
const compareDepth = 3;

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  // A React element is compared by identity: its props may hold anything.
  if ("$$typeof" in value) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sameValue(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (depth === 0) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return (
      a.length === b.length &&
      a.every((entry, index) => sameValue(entry, b[index], depth - 1))
    );
  if (!plainObject(a) || !plainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        sameValue(a[key], b[key], depth - 1),
    )
  );
}

/**
 * The messages, each as the render before held it when nothing it shows
 * changed: a transcript built anew whenever one message streams keeps the
 * others' identity, so their rows (memoized) are not rendered again.
 */
export function useStableMessages(
  messages: ChatMessageItem[],
): ChatMessageItem[] {
  const held = useRef<ChatMessageItem[]>([]);
  return useMemo(() => {
    const previous = new Map(
      held.current.map((message) => [message.id, message]),
    );
    const stable = messages.map((message) => {
      const before = previous.get(message.id);
      return before && sameValue(before, message, compareDepth)
        ? before
        : message;
    });
    // Nothing changed at all: the list itself stays the one shown.
    if (
      stable.length === held.current.length &&
      stable.every((message, index) => message === held.current[index])
    )
      return held.current;
    held.current = stable;
    return stable;
  }, [messages]);
}
