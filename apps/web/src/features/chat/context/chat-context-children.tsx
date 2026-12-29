import { useTranslation } from "react-i18next";
import {
  FinishedFold,
  useRevealedRow,
} from "../../../components/finished-fold";
import {
  ContextHeading,
  ContextRow,
  ContextRowCopy,
  ContextSection,
} from "../../../components/ui/context-card";
import { MetaLine } from "../../../components/ui/meta-line";
import { RowMenu } from "../../../components/ui/row-menu";
import { navigateToChat } from "../../../lib/in-app-navigation";
import { WorkInventoryError } from "./chat-context-work";
import { workActions } from "./chat-work-state";
import { childChatGroups, type ChildChat } from "./child-chats";
import { ChildChatIcon } from "./child-chat-state";
import type { SessionWorkController } from "./use-session-work";

/**
 * The sessions this chat started, each its own chat: a row opens it beside
 * this one. Only a chat that started any has the section.
 */
export function ChildChatsSection({
  canControl,
  chatKey,
  childChats,
  controller,
  onOpen,
  reveal,
}: {
  canControl: boolean;
  chatKey?: string;
  childChats: readonly ChildChat[];
  controller: SessionWorkController;
  onOpen: (child: ChildChat) => void;
  reveal?: { ids: string[] };
}) {
  const { t } = useTranslation("chat");
  const rowRef = useRevealedRow(reveal);
  if (!childChats.length) return null;
  const revealed = new Set(reveal?.ids ?? []);
  const { shown, folded } = childChatGroups(childChats, revealed);
  const row = (child: ChildChat) => (
    <div className="flex min-w-0 items-center" key={child.sessionId}>
      <ContextRow
        className="flex-1"
        data-child-chat={child.sessionId}
        data-state={child.state}
        onClick={() => onOpen(child)}
        ref={rowRef(child.workId)}
        selected={revealed.has(child.workId)}
        title={child.title}
      >
        <ChildChatIcon state={child.state} />
        <ContextRowCopy
          detail={
            <MetaLine as="span">
              <span>{t(`childChats.state.${child.state}`)}</span>
              {child.updateTime ? (
                <time
                  dateTime={child.updateTime.dateTime}
                  title={child.updateTime.title}
                >
                  {child.updateTime.label}
                </time>
              ) : null}
            </MetaLine>
          }
          title={child.title}
          wrap
        />
      </ContextRow>
      <RowMenu
        compact
        disabled={Boolean(controller.busy)}
        items={[
          {
            key: "open",
            label: t("childChats.openAlone"),
            onSelect: () => navigateToChat(child.sessionId, child.workspaceId),
          },
          ...(canControl ? workActions(child.work) : []).map((action) => ({
            key: action,
            label:
              action === "run" && child.state !== "running"
                ? t("work.restart")
                : t(`work.action.${action}`),
            onSelect: () => void controller.control(action, child.work),
          })),
        ]}
        label={t("work.actionsFor", { title: child.title })}
      />
    </div>
  );
  return (
    <ContextSection
      aria-label={t("childChats.title")}
      className="py-4"
      data-child-chats=""
    >
      <ContextHeading count={childChats.length}>
        {t("childChats.title")}
      </ContextHeading>
      {controller.controlError &&
      childChats.some(({ workId }) => workId === controller.controlTargetId) ? (
        <WorkInventoryError canControl={canControl} controller={controller} />
      ) : null}
      <div className="grid gap-1">
        {shown.map(row)}
        {folded.length ? (
          <FinishedFold
            appearance="plain"
            label={t("childChats.quiet", { count: folded.length })}
            memoryKey={chatKey && `${chatKey}:child-chats`}
          >
            {folded.map(row)}
          </FinishedFold>
        ) : null}
      </div>
    </ContextSection>
  );
}
