import {
  CircleAlert,
  CircleHelp,
  CircleDot,
  Hourglass,
  LoaderCircle,
  MessageSquareText,
} from "lucide-react";
import { cn } from "../../../lib/cn";
import type { ChildChatState } from "./child-chats";

const stateIcon = {
  needs_you: CircleHelp,
  failed: CircleAlert,
  asking: CircleHelp,
  running: LoaderCircle,
  unread: CircleDot,
  waiting_device: Hourglass,
  idle: MessageSquareText,
} as const;

const stateColor: Record<ChildChatState, string> = {
  needs_you: "text-(--fdy-accent-dark)",
  failed: "text-error-text",
  asking: "text-warning-text",
  running: "text-ink-muted",
  unread: "text-info-text",
  waiting_device: "text-warning-text",
  idle: "text-ink-faint",
};

/** A child session's state as its mark; the words beside it name it. */
export function ChildChatIcon({
  size = 16,
  state,
}: {
  size?: number;
  state: ChildChatState;
}) {
  const Icon = stateIcon[state];
  return (
    <Icon
      aria-hidden="true"
      className={cn(
        "flex-none",
        stateColor[state],
        state === "running" && "animate-row-spin motion-reduce:animate-none",
      )}
      size={size}
    />
  );
}
