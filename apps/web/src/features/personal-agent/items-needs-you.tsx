import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import { ClampedText } from "../../components/ui/clamped-text";
import {
  ContextLinkRow,
  ContextList,
  ContextRowCopy,
} from "../../components/ui/context-card";
import { pendingHref } from "../../lib/in-app-navigation";
import { relativeWhen } from "../../lib/time-format";

/** An item wait's title is an excerpt from the first line of its reason. */
export function matchingItemWait(item: PersonalAgentItem) {
  const reason = item.plan?.waitingFor;
  if (!reason || item.plan?.waitingOn !== "person") return undefined;
  const firstLine = reason.trim().split("\n", 1)[0]?.trim();
  return item.needsYou?.find(
    ({ source, title }) =>
      source === "item_wait" &&
      Boolean(title) &&
      (title === firstLine ||
        (title.endsWith("…") &&
          title.length > 1 &&
          firstLine?.startsWith(title.slice(0, -1)))),
  );
}

/**
 * Questions can be answered here. Other entries link to Needs you.
 */
export function ItemNeedsYou({
  item,
  itemWaitId,
  renderPendingQuestion,
}: {
  item: PersonalAgentItem;
  itemWaitId?: string;
  renderPendingQuestion?: (id: string) => ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const entries = item.needsYou ?? [];
  return (
    <ContextList className="list-none gap-1">
      {entries.map((entry) => {
        const reason =
          entry.id === itemWaitId ? item.plan?.waitingFor : undefined;
        const question = renderPendingQuestion?.(entry.id);
        if (question === false && !reason) return null;
        return (
          <div className="grid min-w-0 gap-1" key={entry.id}>
            {reason ? <ClampedText tone="ink">{reason}</ClampedText> : null}
            {question ?? (
              <ContextLinkRow
                aria-label={`${entry.title} · ${t("items.needsYou.open")}`}
                href={pendingHref()}
                rel="noopener"
                target="_blank"
                title={entry.title}
              >
                <ContextRowCopy
                  detail={relativeWhen(entry.createdAt)}
                  title={reason ? t("items.needsYou.open") : entry.title}
                />
                <ArrowUpRight
                  aria-hidden="true"
                  className="flex-none text-ink-faint"
                  size={14}
                />
              </ContextLinkRow>
            )}
          </div>
        );
      })}
    </ContextList>
  );
}
