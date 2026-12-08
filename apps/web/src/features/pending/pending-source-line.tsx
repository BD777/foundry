import { ArrowUpRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { relativeWhen } from "../../lib/time-format";
import { chatHref, itemHref } from "../../lib/in-app-navigation";

function SourceLink({
  href,
  label,
  title,
  quiet,
}: {
  href: string;
  label: string;
  title: string;
  quiet?: boolean;
}) {
  return (
    <AppLink
      className={
        quiet
          ? "flex min-w-0 items-center gap-1 whitespace-nowrap text-ink-muted underline-offset-2 hover:underline focus-visible:underline"
          : "flex min-w-0 items-center gap-1 text-ink underline-offset-2 hover:underline focus-visible:underline @min-[36rem]:max-w-1/2 only:max-w-full"
      }
      href={href}
      title={title}
    >
      <span className="shrink-0 text-ink-muted">{label}</span>{" "}
      <span
        className={
          quiet ? "truncate underline decoration-line-soft" : "truncate"
        }
      >
        {title}
      </span>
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
  questionRequest = false,
  hideGroupedSource = false,
}: {
  item: PendingItem;
  hideItem?: boolean;
  currentSessionId?: string;
  questionRequest?: boolean;
  hideGroupedSource?: boolean;
}) {
  const { t } = useTranslation("pending");
  const itemId = hideItem ? undefined : item.itemId;
  const sessionId =
    item.sessionId === currentSessionId && !questionRequest
      ? undefined
      : item.sessionId;
  if (questionRequest) {
    const time = item.resolvedAt || item.createdAt;
    const sameSource =
      hideGroupedSource && Boolean(sessionId) && sessionId === currentSessionId;
    const hasSource = !sameSource && Boolean(sessionId || itemId);
    return (
      <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs leading-snug text-ink-muted">
        {sameSource ? null : sessionId ? (
          <SourceLink
            href={chatHref(sessionId, item.sessionWorkspaceId)}
            label={t("item.questionFrom")}
            quiet
            title={item.sessionTitle || t("page.untitled")}
          />
        ) : itemId ? (
          <SourceLink
            href={itemHref(itemId)}
            label={t("item.questionFrom")}
            quiet
            title={item.itemText || t("page.untitled")}
          />
        ) : null}
        {time ? (
          <span className="flex shrink-0 items-center gap-1.5">
            {hasSource ? <span aria-hidden="true">·</span> : null}
            <time className="tabular-nums" dateTime={time} title={time}>
              {relativeWhen(time)}
            </time>
          </span>
        ) : null}
      </div>
    );
  }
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
