import {
  ChevronDown,
  PanelRight,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { ConversationHeader } from "../../components/conversation/conversation-frame";
import type { ChatSideHost } from "./chat-surface-types";
import { ChildChatIcon } from "./context/child-chat-state";

/**
 * The head of a chat open beside the one that started it: its title switches
 * among the other child sessions, and the chat opens on its own or closes.
 */
export function SideChatHeader({
  contextOpen,
  host,
  onToggleContext,
  title,
}: {
  /** Undefined: the chat has no details to show. */
  contextOpen?: boolean;
  host: ChatSideHost;
  onToggleContext: () => void;
  title: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const others = host.children.filter(
    (child) => child.sessionId !== host.sessionId,
  );
  const waiting = others.filter((child) => child.state === "needs_you").length;
  const name = (
    <strong className="min-w-0 truncate text-md leading-[1.3] font-semibold text-ink">
      {title}
    </strong>
  );
  return (
    <ConversationHeader className="px-3.5">
      {others.length ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={t("childChats.switch", { title })}
              className="-ml-1.5 min-w-0 flex-1 justify-start gap-1.5 px-1.5"
              size="sm"
              variant="ghost"
            >
              {name}
              <ChevronDown
                aria-hidden="true"
                className="flex-none text-ink-faint"
                size={15}
              />
              {waiting ? (
                <span className="flex-none text-xs font-semibold text-(--fdy-accent-dark)">
                  {t("childChats.othersWaiting", { count: waiting })}
                </span>
              ) : null}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-80">
            {host.children.map((child) => (
              <DropdownMenuItem
                aria-current={
                  child.sessionId === host.sessionId ? "true" : undefined
                }
                className="aria-[current=true]:bg-selection"
                key={child.sessionId}
                onSelect={() => host.onSelect(child)}
              >
                <ChildChatIcon size={15} state={child.state} />
                <span className="min-w-0 flex-1 truncate">{child.title}</span>
                <span className="flex-none text-2xs text-ink-faint">
                  {t(`childChats.state.${child.state}`)}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span className="flex min-w-0 flex-1">{name}</span>
      )}
      <div className="inline-flex flex-none items-center gap-0.5">
        {contextOpen !== undefined ? (
          <Button
            aria-label={
              contextOpen ? t("contextCard.hide") : t("contextCard.show")
            }
            aria-pressed={contextOpen}
            className="data-[active=true]:bg-control-ghost-hover data-[active=true]:text-ink"
            data-active={contextOpen ? "true" : "false"}
            onClick={onToggleContext}
            size="icon"
            variant="ghost"
          >
            <PanelRight size={16} />
          </Button>
        ) : null}
        <Button
          aria-label={t("childChats.openAlone")}
          onClick={host.onOpenAlone}
          size="icon"
          title={t("childChats.openAlone")}
          variant="ghost"
        >
          <SquareArrowOutUpRight size={15} />
        </Button>
        <Button
          aria-label={t("childChats.close")}
          onClick={host.onClose}
          size="icon"
          title={t("childChats.close")}
          variant="ghost"
        >
          <X size={17} />
        </Button>
      </div>
    </ConversationHeader>
  );
}
