import { ArrowUpRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { chatHref, itemHref } from "../../lib/in-app-navigation";

function SourceLink({
  href,
  label,
  title,
}: {
  href: string;
  label: string;
  title: string;
}) {
  return (
    <AppLink
      className="flex min-w-0 items-center gap-1 text-ink underline-offset-2 hover:underline focus-visible:underline @min-[36rem]:flex-1"
      href={href}
      title={title}
    >
      <span className="shrink-0 text-ink-muted">{label}</span>{" "}
      <span className="truncate">{title}</span>
      <ArrowUpRight
        aria-hidden="true"
        className="shrink-0 text-ink-muted"
        size={12}
      />
    </AppLink>
  );
}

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
  return (
    <div className="@container min-w-0 text-xs leading-snug">
      <div className="flex min-w-0 flex-col gap-y-0.5 @min-[36rem]:flex-row @min-[36rem]:gap-x-4">
        {itemId ? (
          <SourceLink
            href={itemHref(itemId)}
            label={t("item.itemRef")}
            title={item.itemText || t("page.untitled")}
          />
        ) : null}
        {sessionId ? (
          <SourceLink
            href={chatHref(sessionId, item.sessionWorkspaceId)}
            label={t("item.chatRef")}
            title={item.sessionTitle || t("page.untitled")}
          />
        ) : null}
      </div>
    </div>
  );
}
