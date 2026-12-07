import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  ContextHeading,
  ContextList,
  ContextRow,
  ContextRowCopy,
  ContextRowIcon,
  ContextSection,
} from "../../components/ui/context-card";
import { Dialog } from "../../components/ui/dialog";
import { Skeleton } from "../../components/ui/loading";
import { pendingHref } from "../../lib/in-app-navigation";
import {
  pendingQuestionSummary,
  pendingRequest,
} from "../../lib/pending-display";
import { fullWhen, relativeWhen } from "../../lib/time-format";
import { PendingItemCard, pendingKindIcon } from "./pending-item-card";
import { pendingCards, pendingTitle } from "./pending-model";
import { PendingSourceLine } from "./pending-source-line";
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
  const { t: translatePending } = useTranslation("pending");
  const [selection, setSelection] = useState<{
    id: string;
    trigger: HTMLElement;
  }>();
  const [busy, setBusy] = useState(false);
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
      setBusy(true);
      try {
        await action(...args);
        void onChanged();
      } finally {
        setBusy(false);
      }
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
  const selected = cards.find(({ item }) => item.id === selection?.id);
  const count = entries.filter(pendingRequest).length;

  return (
    <ContextSection
      className="grid min-w-0 gap-2 px-3 py-3"
      aria-label={t("home.needsYou.title")}
    >
      <ContextHeading className="mb-0">
        {pending.list
          ? t("items.needsYou.titleWithCount", { count })
          : t("home.needsYou.title")}
      </ContextHeading>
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
      {cards.length ? (
        <ContextList className="min-w-0 gap-0">
          {cards.map(({ item: entry, questionSet }) => {
            const { icon: Icon, tone } = pendingKindIcon[entry.source];
            const source = translatePending(
              entry.source === "connector_write"
                ? "source.connector"
                : `source.${entry.source}`,
            );
            const summary = pendingQuestionSummary(entry, translatePending);
            const title = pendingTitle(entry, translatePending);

            return (
              <div className="grid min-w-0" key={entry.id}>
                <ContextRow
                  title={title}
                  aria-haspopup="dialog"
                  onClick={(event) =>
                    setSelection({ id: entry.id, trigger: event.currentTarget })
                  }
                >
                  <ContextRowIcon tone={tone}>
                    <Icon aria-hidden="true" size={14} />
                  </ContextRowIcon>
                  <ContextRowCopy
                    detail={
                      <>
                        {summary ? (
                          <span className="block whitespace-normal">
                            {summary}
                          </span>
                        ) : null}
                        {source}
                      </>
                    }
                    title={title}
                  />
                  <time
                    className="shrink-0 text-2xs text-ink-faint tabular-nums"
                    dateTime={entry.createdAt}
                    title={fullWhen(entry.createdAt)}
                  >
                    {relativeWhen(entry.createdAt)}
                  </time>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-ink-faint"
                    size={14}
                  />
                </ContextRow>
                {entry.sessionId ? (
                  <div className="min-w-0 ps-11 pb-1">
                    <PendingSourceLine hideItem item={entry} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </ContextList>
      ) : null}
      {cards[0] ? (
        <AppLink
          className="justify-self-start text-xs text-ink-muted underline-offset-2 hover:underline"
          href={pendingHref(cards[0].item.id)}
        >
          {t("items.needsYou.open")}
        </AppLink>
      ) : null}
      <Dialog
        busy={busy}
        description={item.text}
        onClose={() => setSelection(undefined)}
        open={selected !== undefined}
        returnFocusTo={selection?.trigger}
        size="wide"
        title={t("home.needsYou.title")}
      >
        {selected ? (
          <PendingItemCard
            drafts={drafts}
            item={selected.item}
            key={selected.item.id}
            onOpenMessage={(entry) => {
              const focused = document.activeElement;
              onOpenSource(
                entry,
                focused instanceof HTMLElement &&
                  focused.closest('[role="dialog"]')
                  ? focused
                  : (selection?.trigger ?? null),
              );
            }}
            pending={actions}
            questionSet={selected.questionSet}
            where="item"
          />
        ) : null}
      </Dialog>
    </ContextSection>
  );
}
