import {
  ChevronLeft,
  CircleCheck,
  Lock,
  MessagesSquare,
  PanelRight,
  Target,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui/button";
import {
  ChatThreadTitle,
  ConversationHeader,
} from "../../components/conversation/conversation-frame";
import type { ChatGoalItem } from "./chat-types";
import { GoalStatusBadge } from "./context/chat-context-goal";
import { WaitingChildrenStatus } from "./waiting-children-status";

/**
 * The open chat's title, waiting children, narrow screens' way back to the
 * list, and the context panel toggle (`contextOpen` undefined: no panel).
 * A private chat says so under its title and offers Done.
 */
export function ChatThreadHeader({
  tracking,
  contextOpen,
  goal,
  hiddenTurns,
  onBack,
  onlyMine,
  onOnlyMineChange,
  onRevealWaitingChildren,
  onToggleContext,
  privateChat,
  title,
  waitingChildCount,
}: {
  tracking?: ReactNode;
  contextOpen: boolean | undefined;
  /**
   * The open session's goal: where the details panel is a card over the
   * chat, the header names its status and opens the panel.
   */
  goal?: ChatGoalItem;
  /** Turns the person did not start, hidden by "only my conversation" now. */
  hiddenTurns: number;
  onlyMine: boolean;
  onOnlyMineChange: (onlyMine: boolean) => void;
  onBack?: () => void;
  onRevealWaitingChildren?: () => void;
  onToggleContext: () => void;
  privateChat?: { onDone?: () => void };
  title: ReactNode;
  waitingChildCount?: number;
}) {
  const { t } = useTranslation("chat");
  return (
    <ConversationHeader>
      {onBack ? (
        <Button
          className="hidden flex-none pl-1 max-sidebar:inline-flex"
          onClick={onBack}
          size="sm"
          variant="ghost"
        >
          <ChevronLeft size={16} />
          {t("list.title")}
        </Button>
      ) : null}
      <ChatThreadTitle
        caption={
          privateChat ? (
            <span className="inline-flex items-center gap-1">
              <Lock aria-hidden="true" size={10} />
              {t("privateChat.label")}
            </span>
          ) : undefined
        }
        title={title}
      />
      <WaitingChildrenStatus
        count={waitingChildCount ?? 0}
        onOpen={onRevealWaitingChildren}
      />
      <div className="inline-flex flex-none items-center gap-2">
        {tracking}
        {privateChat?.onDone ? (
          <Button onClick={privateChat.onDone} size="sm" variant="ghost">
            <CircleCheck aria-hidden="true" size={14} />
            {t("privateChat.done")}
          </Button>
        ) : null}
        {goal && contextOpen !== undefined ? (
          <Button
            aria-expanded={contextOpen}
            className="hidden max-[1360px]:inline-flex"
            onClick={onToggleContext}
            size="sm"
            variant="ghost"
          >
            <Target aria-hidden="true" size={14} />
            <span className="max-[600px]:sr-only">{t("goal.title")}</span>
            <GoalStatusBadge goal={goal} />
          </Button>
        ) : null}
        <Button
          aria-pressed={onlyMine}
          className="data-[active=true]:bg-control-ghost-hover data-[active=true]:text-ink"
          data-active={onlyMine ? "true" : "false"}
          onClick={() => onOnlyMineChange(!onlyMine)}
          size="sm"
          title={t(onlyMine ? "onlyMine.offHint" : "onlyMine.onHint")}
          variant="ghost"
        >
          <MessagesSquare aria-hidden="true" size={14} />
          <span className="max-[600px]:sr-only">
            {onlyMine && hiddenTurns > 0
              ? t("onlyMine.hidden", { count: hiddenTurns })
              : t("onlyMine.label")}
          </span>
        </Button>
        {contextOpen !== undefined ? (
          <Button
            aria-label={
              contextOpen ? t("contextCard.hide") : t("contextCard.show")
            }
            className="hidden max-[1360px]:inline-flex data-[active=true]:bg-control-ghost-hover data-[active=true]:text-ink"
            data-active={contextOpen ? "true" : "false"}
            onClick={onToggleContext}
            size="icon"
            variant="ghost"
          >
            <PanelRight size={16} />
          </Button>
        ) : null}
      </div>
    </ConversationHeader>
  );
}
