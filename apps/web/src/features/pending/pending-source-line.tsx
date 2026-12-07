import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { MetaLine } from "../../components/ui/meta-line";
import { chatHref, itemHref } from "../../lib/in-app-navigation";

const linkClass =
  "min-w-0 truncate text-info-text underline underline-offset-2 hover:text-ink focus-visible:text-ink";

export function PendingSourceLine({
  item,
  hideItem,
  currentSessionId,
}: {
  item: PendingItem;
  hideItem?: boolean;
  currentSessionId?: string;
}) {
  const { t } = useTranslation("pending");
  const itemId = hideItem ? undefined : item.itemId;
  const sessionId =
    item.sessionId === currentSessionId ? undefined : item.sessionId;
  if (!itemId && !sessionId) return null;
  const itemTitle = item.itemText || t("page.untitled");
  const sessionTitle = item.sessionTitle || t("page.untitled");
  return (
    <MetaLine className="text-xs leading-snug text-ink-muted">
      {itemId ? (
        <AppLink
          className={linkClass}
          href={itemHref(itemId)}
          title={itemTitle}
        >
          {t("item.itemRef", { text: itemTitle })}
        </AppLink>
      ) : null}
      {sessionId ? (
        <AppLink
          className={linkClass}
          href={chatHref(sessionId, item.sessionWorkspaceId)}
          title={sessionTitle}
        >
          {t("item.chatRef", { text: sessionTitle })}
        </AppLink>
      ) : null}
    </MetaLine>
  );
}
