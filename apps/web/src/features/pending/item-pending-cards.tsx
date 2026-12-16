import { useLayoutEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  CornerDownLeft,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItem } from "@bd777/foundry-protocol";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  ContextList,
  ContextRow,
  ContextRowCopy,
  ContextRowIcon,
  ContextSection,
} from "../../components/ui/context-card";
import { StickyQuestionFooterContext } from "../../components/conversation/question-form";
import { Dialog } from "../../components/ui/dialog";
import { Skeleton } from "../../components/ui/loading";
import { pendingHref } from "../../lib/in-app-navigation";
import {
  pendingDecisionQuestion,
  pendingRequest,
} from "../../lib/pending-display";
import { compactWhen, fullWhen } from "../../lib/time-format";
import { PendingItemCard, pendingKindIcon } from "./pending-item-card";
import {
  pendingCards,
  pendingTitle,
  type PendingCardEntry,
} from "./pending-model";
import { usePendingDraft, type PendingDrafts } from "./use-pending-draft";
import { PendingReply } from "./pending-reply";
import type { PendingItems } from "./use-pending-items";

function requestKind(item: PendingItem) {
  if (item.approval || item.source === "connector_write") return "approvals";
  if (pendingDecisionQuestion(item) || item.waitQuestion?.choices.length)
    return "questions";
  return "actions";
}

/**
 * The open entry of an item in trouble (item_attention) that its own page
 * shows in the item's attention notice instead of among its requests: one
 * place says what went wrong. Undefined when the item is not in attention
 * (the entry then shows as a request like any other).
 */
function attentionEntry(
  item: PersonalAgentItem,
  entries: readonly PendingItem[] | undefined,
): PendingItem | undefined {
  if (item.activity?.tier !== "attention") return undefined;
  return entries?.find(
    (entry) =>
      entry.itemId === item.id &&
      entry.source === "item_attention" &&
      pendingRequest(entry),
  );
}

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
    id?: string;
    trigger: HTMLElement;
    fromList: boolean;
  }>();
  const [busy, setBusy] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const entries =
    pending.list?.items.filter(
      (entry) =>
        entry.itemId === item.id &&
        entry.source !== "digest" &&
        entry.source !== "item_done" &&
        pendingRequest(entry),
    ) ?? [];
  // The item's attention notice carries its item_attention entry.
  const shownInNotice = attentionEntry(item, entries);
  const requests = shownInNotice
    ? entries.filter((entry) => entry !== shownInNotice)
    : entries;
  const cards = pendingCards(requests);
  const selected = cards.find(({ item }) => item.id === selection?.id);
  const showingList = Boolean(selection?.fromList && !selected && cards.length);

  useLayoutEffect(() => {
    if (showingList) first.current?.focus();
    else if (selection?.fromList) back.current?.focus();
  }, [selection, showingList]);

  const loading =
    !pending.list &&
    Boolean(
      item.needsYou?.some(
        (entry) =>
          entry.source !== "item_attention" ||
          item.activity?.tier !== "attention",
      ),
    );
  if (!cards.length && !loading) return null;

  function after<Args extends unknown[], Result>(
    action: (...args: Args) => Promise<Result>,
  ) {
    return async (...args: Args) => {
      setBusy(true);
      try {
        const result = await action(...args);
        void onChanged();
        return result;
      } finally {
        setBusy(false);
      }
    };
  }

  function cardDetail({ item: entry, questionSet }: PendingCardEntry) {
    const count =
      entry.questions?.length ||
      questionSet?.length ||
      entry.questionSetHeaders?.length ||
      (requestKind(entry) === "questions" ? 1 : 0);
    return [
      count > 1 ? translatePending("item.questionSet", { count }) : "",
      entry.source === "assistant_question"
        ? t("items.needsYou.assistantAsking")
        : translatePending(`source.${entry.source}`),
      compactWhen(entry.createdAt),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const single = cards.length === 1 ? cards[0] : undefined;
  const Icon = single ? pendingKindIcon[single.item.source].icon : CircleHelp;
  const title = single
    ? pendingTitle(single.item, translatePending)
    : t("items.needsYou.waiting", { count: cards.length });
  const counts = { questions: 0, approvals: 0, actions: 0 };
  let oldest: string | undefined;
  for (const entry of requests) {
    counts[requestKind(entry)] += entry.questions?.length || 1;
    if (!oldest || entry.createdAt < oldest) oldest = entry.createdAt;
  }
  const summary = single
    ? cardDetail(single)
    : [
        ...Object.entries(counts).flatMap(([kind, count]) =>
          count
            ? [t(`items.needsYou.${kind as keyof typeof counts}`, { count })]
            : [],
        ),
        t("items.needsYou.oldest", { at: compactWhen(oldest) }),
      ].join(" · ");
  const titleTime = fullWhen(single?.item.createdAt ?? oldest);
  const pendingLink = selected?.item.id ?? cards[0]?.item.id;

  return (
    <ContextSection
      className="grid min-w-0 gap-2 border-b border-warning-border bg-orange-tint px-3 py-2.5"
      aria-label={t("home.needsYou.title")}
    >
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
        <Skeleton label={t("loading")} rows={1} variant="rows" />
      ) : null}
      {cards.length ? (
        <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-0.5">
          <Icon
            aria-hidden="true"
            className="mt-0.5 text-warning-text"
            size={15}
          />
          <p
            className="line-clamp-2 text-sm leading-snug text-ink wrap-anywhere"
            title={title}
          >
            {title}
          </p>
          <Button
            aria-haspopup="dialog"
            aria-label={
              single ? t("items.needsYou.reviewTitle", { title }) : undefined
            }
            onClick={(event) =>
              setSelection({
                id: single?.item.id,
                trigger: event.currentTarget,
                fromList: !single,
              })
            }
            size="sm"
            variant="primary"
          >
            {t(single ? "items.needsYou.review" : "items.needsYou.view")}
          </Button>
          <p
            className="col-start-2 col-end-4 truncate text-xs leading-snug text-warning-text"
            title={[summary, titleTime].filter(Boolean).join(" · ")}
          >
            {summary}
          </p>
        </div>
      ) : null}
      <Dialog
        // The card's own footer sticks to the body's bottom edge, so the body
        // has no bottom padding there; the wrapper below restores the space.
        bodyClassName={selected ? "pb-0 max-[700px]:pb-0" : undefined}
        busy={busy}
        description={item.text}
        footer={
          pendingLink ? (
            <Button asChild size="sm" variant="ghost">
              <AppLink href={pendingHref(pendingLink)}>
                {t("items.needsYou.open")}
              </AppLink>
            </Button>
          ) : undefined
        }
        headerLeading={
          selected && selection?.fromList ? (
            <Button
              aria-label={t("items.needsYou.backToRequests")}
              disabled={busy}
              onClick={() => setSelection({ ...selection, id: undefined })}
              ref={back}
              size="icon"
              variant="ghost"
            >
              <ChevronLeft aria-hidden="true" size={18} />
            </Button>
          ) : undefined
        }
        onClose={() => setSelection(undefined)}
        open={Boolean(selected) || showingList}
        returnFocusTo={selection?.trigger}
        size="wide"
        title={t("home.needsYou.title")}
      >
        {selected ? (
          <div className="min-w-0 pb-6 max-[700px]:pb-4.5">
            <StickyQuestionFooterContext.Provider value>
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
                pending={{
                  changeState: after(pending.changeState),
                  reply: after(pending.reply),
                  replySet: after(pending.replySet),
                  retry: after(pending.retry),
                  decide: after(pending.decide),
                }}
                questionSet={selected.questionSet}
                where="item"
              />
            </StickyQuestionFooterContext.Provider>
          </div>
        ) : showingList ? (
          <ContextList className="gap-0">
            {cards.map((card, index) => {
              const { item: entry } = card;
              const { icon: Icon, tone } = pendingKindIcon[entry.source];
              const title = pendingTitle(entry, translatePending);
              return (
                <ContextRow
                  key={entry.id}
                  onClick={() =>
                    selection && setSelection({ ...selection, id: entry.id })
                  }
                  ref={index === 0 ? first : undefined}
                  title={title}
                >
                  <ContextRowIcon bare tone={tone}>
                    <Icon aria-hidden="true" size={15} />
                  </ContextRowIcon>
                  <ContextRowCopy detail={cardDetail(card)} title={title} />
                  <ChevronRight
                    aria-hidden="true"
                    className="text-ink-faint"
                    size={14}
                  />
                </ContextRow>
              );
            })}
          </ContextList>
        ) : null}
      </Dialog>
    </ContextSection>
  );
}

/**
 * On an item in trouble's own page (DEV-422), the person's reply to its
 * attention entry, inside the item's attention notice: their words go to
 * whoever follows the item (or start its own conversation when its holder
 * failed), through the entry's answer route; "not needed" dismisses it.
 */
export function ItemAttentionReply({
  drafts,
  item,
  onChanged,
  pending,
}: {
  drafts: PendingDrafts;
  item: PersonalAgentItem;
  onChanged: () => Promise<void>;
  pending: PendingItems;
}) {
  const entry = attentionEntry(item, pending.list?.items);
  return entry ? (
    <AttentionReply
      drafts={drafts}
      entry={entry}
      key={entry.id}
      onChanged={onChanged}
      pending={pending}
    />
  ) : null;
}

function AttentionReply({
  drafts,
  entry,
  onChanged,
  pending,
}: {
  drafts: PendingDrafts;
  entry: PendingItem;
  onChanged: () => Promise<void>;
  pending: PendingItems;
}) {
  const { t } = useTranslation("pending");
  const [replying, setReplying] = usePendingDraft(
    drafts,
    entry.id,
    "replying",
    false,
  );
  const [draft, setDraft] = usePendingDraft(drafts, entry.id, "text", "");
  const [busy, setBusy] = useState<"" | "send" | "state">("");
  const [error, setError] = useState("");
  const act = async (
    kind: "send" | "state",
    change: () => Promise<void>,
    failedKey: "item.sendFailed" | "item.changeFailed",
  ) => {
    setBusy(kind);
    setError("");
    try {
      await change();
      void onChanged();
      return true;
    } catch (reason) {
      setError(
        t(failedKey, {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
      return false;
    } finally {
      setBusy("");
    }
  };
  return (
    <>
      {replying ? null : (
        <Button
          disabled={Boolean(busy)}
          onClick={() => setReplying(true)}
          size="compact"
          variant="secondary"
        >
          <CornerDownLeft aria-hidden="true" size={14} />
          {t("item.questionReply")}
        </Button>
      )}
      <Button
        busy={busy === "state"}
        disabled={Boolean(busy)}
        onClick={() =>
          void act(
            "state",
            () => pending.changeState(entry, "dismissed"),
            "item.changeFailed",
          )
        }
        size="compact"
        variant="ghost"
      >
        <X aria-hidden="true" size={14} />
        {t("item.notNeeded")}
      </Button>
      {replying ? (
        <div className="basis-full">
          <PendingReply
            compact
            draft={draft}
            drafts={drafts}
            item={entry}
            onCancel={() => setReplying(false)}
            onDraftChange={setDraft}
            onSend={async (text) => {
              const sent = await act(
                "send",
                () => pending.reply(entry, text),
                "item.sendFailed",
              );
              if (sent) {
                setDraft("");
                setReplying(false);
              }
              return sent;
            }}
            sending={busy === "send"}
            title={t("source.item_attention")}
          />
        </div>
      ) : null}
      {error ? (
        <Alert
          className="basis-full"
          size="compact"
          title={error}
          tone="error"
        />
      ) : null}
    </>
  );
}
