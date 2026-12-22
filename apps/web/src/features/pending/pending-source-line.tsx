import { ArrowRight, ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { CompactTime } from "../../components/ui/compact-time";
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

/**
 * Where the request is asked in its assistant's home conversation (PA-40),
 * on a line of its own under where it came from.
 */
function HomeQuestionLink({ href }: { href: string }) {
  const { t } = useTranslation("pending");
  return (
    <AppLink
      className="flex w-fit min-w-0 items-center gap-1 text-xs leading-snug text-ink-muted underline-offset-2 hover:text-ink hover:underline focus-visible:underline"
      data-home-question-link=""
      href={href}
    >
      <span className="truncate">{t("page.seeOnHome")}</span>
      <ArrowRight aria-hidden="true" className="shrink-0" size={12} />
    </AppLink>
  );
}

export function PendingSourceLine({
  homeHref,
  ...props
}: {
  item: PendingItem;
  hideItem?: boolean;
  currentSessionId?: string;
  questionRequest?: boolean;
  hideGroupedSource?: boolean;
  homeHref?: string;
}) {
  const line = <SourceLine {...props} />;
  if (!homeHref) return line;
  return (
    <div className="grid min-w-0 gap-0.5">
      {line}
      <HomeQuestionLink href={homeHref} />
    </div>
  );
}

function SourceLine({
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
}): ReactNode {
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
            <CompactTime at={time} />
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
