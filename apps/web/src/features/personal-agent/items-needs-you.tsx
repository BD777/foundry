import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import {
  ContextLinkRow,
  ContextList,
  ContextRowCopy,
} from "../../components/ui/context-card";
import { Subheading } from "../../components/ui/subheading";
import { pendingHref } from "../../lib/in-app-navigation";
import { relativeWhen } from "../../lib/time-format";

/**
 * Questions can be answered here. Other entries link to Needs you.
 */
export function ItemNeedsYou({
  item,
  renderPendingQuestion,
}: {
  item: PersonalAgentItem;
  renderPendingQuestion?: (id: string) => ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const entries = item.needsYou ?? [];
  if (!entries.length) return null;
  return (
    <section className="grid gap-2">
      <Subheading size="group">{t("home.needsYou.title")}</Subheading>
      <ContextList className="list-none gap-1">
        {entries.map((entry) => {
          const question = renderPendingQuestion?.(entry.id);
          if (question === false) return null;
          return (
            <div key={entry.id}>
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
                    title={entry.title}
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
    </section>
  );
}
