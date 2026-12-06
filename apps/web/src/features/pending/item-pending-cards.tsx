import { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/loading";
import { Subheading } from "../../components/ui/subheading";
import { pendingHref } from "../../lib/in-app-navigation";
import { PendingItemCard } from "./pending-item-card";
import { pendingCards } from "./pending-model";
import type { PendingDrafts } from "./use-pending-draft";
import type { PendingItems } from "./use-pending-items";

export function ItemPendingCards({
  drafts,
  item,
  onChanged,
  onOpenSource,
  pending,
}: {
  drafts: PendingDrafts;
  item: PersonalAgentItem;
  onChanged: () => Promise<void>;
  onOpenSource: (entry: PendingItem, trigger: HTMLElement | null) => void;
  pending: PendingItems;
}) {
  const { t } = useTranslation("personalAgent");
  const trigger = useRef<HTMLElement | null>(null);
  const entries =
    pending.list?.items.filter(
      (entry) =>
        entry.itemId === item.id &&
        entry.state === "open" &&
        entry.handler !== "assistant" &&
        entry.source !== "digest",
    ) ?? [];
  const loading = !pending.list && Boolean(item.needsYou?.length);
  if (!entries.length && !loading) return null;

  function after<Args extends unknown[]>(
    action: (...args: Args) => Promise<void>,
  ) {
    return async (...args: Args) => {
      await action(...args);
      void onChanged();
    };
  }
  const actions = {
    changeState: after(pending.changeState),
    reply: after(pending.reply),
    replySet: after(pending.replySet),
    retry: after(pending.retry),
    decide: after(pending.decide),
  };
  const cards = pendingCards(entries);

  return (
    <section
      className="grid min-w-0 gap-2 border-t border-line-soft pt-3"
      aria-label={t("home.needsYou.title")}
      onFocusCapture={(event) => {
        if (
          event.target instanceof HTMLElement &&
          event.currentTarget.contains(event.target)
        ) {
          trigger.current = event.target;
        }
      }}
    >
      <Subheading>{t("home.needsYou.title")}</Subheading>
      {pending.failed ? (
        <Alert
          title={t("items.needsYou.loadFailed")}
          tone="error"
          size="compact"
          actions={
            <Button size="sm" onClick={pending.refresh}>
              {t("retry")}
            </Button>
          }
        />
      ) : loading ? (
        <Skeleton label={t("loading")} rows={2} variant="rows" />
      ) : null}
      {cards.map(({ item: entry, questionSet }) => (
        <PendingItemCard
          density="compact"
          drafts={drafts}
          item={entry}
          key={entry.id}
          onOpenMessage={(entry) => onOpenSource(entry, trigger.current)}
          pending={actions}
          questionSet={questionSet}
          where="item"
        />
      ))}
      {cards[0] ? (
        <AppLink
          className="justify-self-start text-xs text-ink-muted underline-offset-2 hover:underline"
          href={pendingHref(cards[0].item.id)}
        >
          {t("items.needsYou.open")}
        </AppLink>
      ) : null}
    </section>
  );
}
