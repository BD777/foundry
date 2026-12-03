import type { TFunction } from "i18next";
import { runtimeCapabilities } from "../agent-runtime/runtime-registry";
import type { ChoiceMenuOption } from "../ui/choice-menu";
import type { ComposerSubmitModifier } from "../ui/message-composer";
import type { ConversationDelivery } from "./conversation-types";

/**
 * Default delivery when Enter is pressed during a running turn:
 * "boundary" if the runtime supports non-destructive step steering,
 * otherwise "turn_end" so plain Enter never interrupts unexpectedly.
 */
export function defaultDeliveryForRuntime(
  runtime?: string,
): ConversationDelivery {
  if (!runtime) return "boundary";
  return runtimeCapabilities(runtime).steer.modes.includes("boundary")
    ? "boundary"
    : "turn_end";
}

/**
 * When a message sent during a running turn enters it (DEV-082): Enter at
 * the turn's next step (or next turn when boundary is unsupported),
 * Ctrl/⌘+Enter interrupts now (when supported), Alt/⌥+Enter after the turn.
 */
export function deliveryForModifier(
  modifier: ComposerSubmitModifier,
  runtime?: string,
): ConversationDelivery {
  if (modifier === "alt") return "turn_end";
  if (modifier === "mod") {
    if (
      !runtime ||
      runtimeCapabilities(runtime).steer.modes.includes("interrupt")
    ) {
      return "interrupt";
    }
    return "turn_end";
  }
  return defaultDeliveryForRuntime(runtime);
}

/** Whether this browser names its keys the Mac way (⌘, ⌥). */
export function macKeys(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
  );
}

export function deliveryShortcut(
  delivery: ConversationDelivery,
  mac = macKeys(),
  runtime?: string,
): string {
  if (delivery === "interrupt") return mac ? "⌘ Enter" : "Ctrl+Enter";
  if (delivery === "turn_end") {
    if (
      runtime &&
      !runtimeCapabilities(runtime).steer.modes.includes("boundary")
    ) {
      return "Enter";
    }
    return mac ? "⌥ Enter" : "Alt+Enter";
  }
  return "Enter";
}

/** The supported ways to send during a turn, driven by the runtime's steer capabilities. */
export function deliveryOptions(
  t: TFunction<"conversation">,
  runtime: string | undefined,
  options: { disabled?: boolean; mac?: boolean; shortcuts?: boolean } = {},
): ChoiceMenuOption<ConversationDelivery>[] {
  const { disabled = false, mac = macKeys(), shortcuts = true } = options;
  const { steer } = runtimeCapabilities(runtime);
  const shortcut = (delivery: ConversationDelivery) =>
    shortcuts ? deliveryShortcut(delivery, mac, runtime) : undefined;
  const items: ChoiceMenuOption<ConversationDelivery>[] = [];
  if (steer.modes.includes("boundary")) {
    items.push({
      value: "boundary",
      label: t("delivery.boundary"),
      reason: t("delivery.boundaryReason"),
      shortcut: shortcut("boundary"),
      disabled,
    });
  }
  if (steer.modes.includes("interrupt")) {
    items.push({
      value: "interrupt",
      label: t("delivery.interrupt"),
      reason:
        steer.interruptBehavior === "queue_next"
          ? t("delivery.interruptReasonClaude")
          : t("delivery.interruptReason"),
      shortcut: shortcut("interrupt"),
      disabled,
    });
  }
  items.push({
    value: "turn_end",
    label: t("delivery.turnEnd"),
    reason: t("delivery.turnEndReason"),
    shortcut: shortcut("turn_end"),
    disabled,
  });
  return items;
}

/** "m:ss" left until at, from now; "0:00" once it passed. */
export function countdown(at: string | undefined, now: number): string {
  const target = at ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(target)) return "";
  const seconds = Math.max(0, Math.ceil((target - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
