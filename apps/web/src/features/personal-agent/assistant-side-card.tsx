import { useTranslation } from "react-i18next";
import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { PendingItem } from "../../api";
import {
  ContextHeading,
  ContextHeadingAction,
  ContextList,
  ContextRow,
  ContextRowCopy,
  ContextSection,
} from "../../components/ui/context-card";
import { Dialog } from "../../components/ui/dialog";
import { pendingHref } from "../../lib/in-app-navigation";
import {
  pendingQuestionSummary,
  pendingTitle,
} from "../../lib/pending-display";

/**
 * The requests that need the person, as the sidebar counts them: its count
 * and the open requests it counts, newest first (notices are not among them).
 */
export interface NeedsYouRequests {
  count: number;
  items: readonly PendingItem[];
  /**
   * A request's card; `inConversation` when the conversation that asked it
   * shows it (PA-40).
   */
  renderRequest?: (
    item: PendingItem,
    trigger: HTMLElement | null,
    inConversation?: boolean,
  ) => ReactNode;
}

/** The titles the entry lists under its count: the newest three. */
const LISTED_TITLES = 3;

/**
 * 「等你处理」: the count the Needs you page shows, headed as the items
 * section is, its 「全部」 opening that page in a new tab so the assistant's
 * conversation stays (DEV-254), then the newest titles, as the page heads
 * them; each opens its item where it was found. The count and the rows are
 * the sidebar's, so the numbers agree. Nothing at zero: the sidebar entry
 * already says it.
 */
export function NeedsYouSection({
  count,
  items = [],
  onOpenItem,
  renderRequest,
  workspaceName,
}: {
  workspaceName?: (id: string) => string | undefined;
  count: number;
  items?: readonly PendingItem[];
  onOpenItem: (itemId: string) => void;
  renderRequest?: NeedsYouRequests["renderRequest"];
}) {
  const { t } = useTranslation("personalAgent");
  const { t: tPending } = useTranslation("pending");
  const [selection, setSelection] = useState<{
    id: string;
    trigger: HTMLElement;
  }>();
  const selected = items.find((item) => item.id === selection?.id);
  const displayName = (value?: string) => {
    const name = value?.trim();
    return name && !/^(?:sess_|ws_|pai_)[\w-]+$/u.test(name) ? name : undefined;
  };
  const context = (item: PendingItem) =>
    [
      displayName(item.itemText) ?? displayName(item.sessionTitle),
      displayName(item.workspaceName) ??
        displayName(workspaceName?.(item.workspaceId)),
    ].filter((name): name is string => Boolean(name));
  if (count <= 0) return null;
  return (
    <ContextSection aria-label={t("home.needsYou.label")}>
      <ContextHeading
        action={
          <ContextHeadingAction
            href={pendingHref()}
            label={t("home.needsYou.open")}
          >
            {t("items.card.all")}
          </ContextHeadingAction>
        }
        count={count}
      >
        {t("home.needsYou.title")}
      </ContextHeading>
      {items.length ? (
        <ContextList className="gap-0.5">
          {items.slice(0, LISTED_TITLES).map((item) => {
            const title =
              displayName(pendingTitle(item, tPending)) ??
              tPending(
                item.source === "connector_write"
                  ? "source.connector"
                  : `source.${item.source}`,
              );
            const names =
              item.source === "item_done"
                ? [
                    [
                      tPending("item.doneNoticeStatus"),
                      (item.excerpt || item.note || "").trim(),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  ]
                : context(item);
            const summary = pendingQuestionSummary(item, tPending);
            return (
              <ContextRow
                key={item.id}
                aria-haspopup={renderRequest ? "dialog" : undefined}
                onClick={(event) => {
                  if (renderRequest)
                    setSelection({ id: item.id, trigger: event.currentTarget });
                  else onOpenItem(item.id);
                }}
                title={title}
              >
                <ContextRowCopy
                  title={title}
                  detail={
                    summary || names.length ? (
                      <>
                        {summary ? (
                          <span className="block whitespace-normal">
                            {summary}
                          </span>
                        ) : null}
                        {names.map((name, index) => (
                          <span className="block truncate" key={index}>
                            {name}
                          </span>
                        ))}
                      </>
                    ) : undefined
                  }
                />
                <ChevronRight
                  aria-hidden="true"
                  className="flex-none text-ink-faint"
                  size={14}
                />
              </ContextRow>
            );
          })}
        </ContextList>
      ) : null}
      {selected && renderRequest ? (
        <Dialog
          size="wide"
          title={t("home.needsYou.title")}
          description={context(selected).join(" · ") || undefined}
          onClose={() => setSelection(undefined)}
          returnFocusTo={selection?.trigger}
        >
          {renderRequest(selected, selection?.trigger ?? null)}
        </Dialog>
      ) : null}
    </ContextSection>
  );
}
