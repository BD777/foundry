import {
  ArrowRight,
  ArrowUpRight,
  Columns2,
  Inbox,
  ListChecks,
  MessageSquareText,
  Sparkles,
  User,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { AppLink } from "../../components/ui/app-link";
import { Button } from "../../components/ui/button";
import {
  chatHref,
  itemHref,
  navigateToIssue,
} from "../../lib/in-app-navigation";
import type { PendingGroup } from "./pending-model";

export function PendingGroupHeading({ group }: { group: PendingGroup }) {
  const { t } = useTranslation("pending");
  const { issueId } = group;
  const href = group.itemId
    ? itemHref(group.itemId)
    : group.sessionId
      ? chatHref(group.sessionId, group.workspaceId)
      : undefined;
  return (
    <header className="flex min-h-7 min-w-0 items-center justify-between gap-3 pl-1">
      <div className="flex min-w-0 items-center gap-2">
        <GroupIcon groupKey={group.key} />
        <h2 className="min-w-0 truncate text-xs font-semibold text-ink-muted">
          {href ? (
            <AppLink
              className="flex min-w-0 items-center gap-1 text-ink underline-offset-2 hover:underline focus-visible:underline"
              href={href}
              title={group.title}
            >
              <span className="truncate">{group.title}</span>
              <ArrowUpRight
                aria-hidden="true"
                className="shrink-0 text-ink-muted"
                size={12}
              />
            </AppLink>
          ) : (
            group.title
          )}
        </h2>
        {group.workspaceName && group.workspaceName !== group.title ? (
          <span className="flex-none text-2xs text-ink-faint">
            {group.workspaceName}
          </span>
        ) : null}
      </div>
      {issueId ? (
        <Button
          className="flex-none text-ink-muted"
          onClick={() => navigateToIssue(issueId)}
          size="sm"
          variant="ghost"
        >
          {t("page.openIssue")}
          <ArrowRight aria-hidden="true" size={14} />
        </Button>
      ) : null}
    </header>
  );
}

/** Where a group's items come from, by its key: a chat, an Issue, an item,
 * the assistant's own inbox, the person's account, or notices. */
const groupIcons: Array<[string, LucideIcon]> = [
  ["session:", MessageSquareText],
  ["issue:", Columns2],
  ["item:", ListChecks],
  ["assistant:", Sparkles],
  ["personal", User],
  ["notices", Inbox],
];

function GroupIcon({ groupKey }: { groupKey: string }) {
  const Icon = groupIcons.find(([prefix]) => groupKey.startsWith(prefix))?.[1];
  return Icon ? (
    <Icon aria-hidden="true" className="flex-none text-ink-faint" size={13} />
  ) : null;
}
