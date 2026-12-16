import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import { Button } from "../../components/ui/button";
import { CompactTime } from "../../components/ui/compact-time";
import { assistantItems, useLive, type AssistantItemsParams } from "../../live";
import { hasUnreadReply } from "../../lib/item-replies";
import { navigateToItems } from "../../lib/in-app-navigation";

/** The person's open items, across their assistants (the side card's read). */
const openItems: AssistantItemsParams = {
  query: { view: "open", limit: 200 },
};

/**
 * Items whose conversation holds an answer the person has not looked at
 * and that no Needs you request already stands for (DEV-419), newest answer
 * first. The item list's live read keeps it current; nothing here counts
 * toward Needs you or notifies.
 */
export function useUnreadItemReplies(): PersonalAgentItem[] {
  const { data } = useLive(assistantItems, openItems);
  return useMemo(
    () =>
      (data?.items ?? [])
        .filter(hasUnreadReply)
        .sort((a, b) => (b.answerAt ?? "").localeCompare(a.answerAt ?? "")),
    [data],
  );
}

export function UnreadItemRepliesView({
  items,
}: {
  items: PersonalAgentItem[];
}) {
  const { t } = useTranslation("pending");
  if (!items.length) return null;
  return (
    <section
      aria-label={t("page.unreadReplies")}
      className="flex min-w-0 flex-col gap-2"
    >
      <h2 className="text-xs font-semibold text-ink-muted">
        {t("page.unreadReplies")}
      </h2>
      <ul className="divide-y divide-line rounded-lg border border-line bg-panel">
        {items.map((item) => (
          <li
            className="relative flex min-w-0 items-baseline gap-2 px-4 py-3"
            key={item.id}
          >
            <span
              aria-hidden="true"
              className="size-1.5 flex-none self-center rounded-full bg-accent"
            />
            <Button
              className="static h-auto min-w-0 flex-1 justify-start p-0 text-left whitespace-normal after:absolute after:inset-0 after:content-['']"
              onClick={() => navigateToItems("", item.id)}
              variant="bare"
            >
              <span className="min-w-0 wrap-anywhere">{item.text}</span>
            </Button>
            {item.answerAt ? (
              <CompactTime
                at={item.answerAt}
                className="flex-none text-xs text-ink-faint"
              />
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
