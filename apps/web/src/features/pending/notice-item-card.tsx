import { useId, useState, type ReactNode } from "react";
import { ArrowRight, Bell, Check, Info, ScrollText } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { cn } from "../../lib/cn";
import { CompactTime } from "../../components/ui/compact-time";
import { fullWhen, relativeWhen } from "../../lib/time-format";

import { pendingOrigin, pendingResolved } from "./pending-model";
import type { PendingItems } from "./use-pending-items";

import {
  PendingCardFrame,
  type PendingCardRowHeader,
} from "./pending-card-frame";

/**
 * A note the assistant's session sends the person that needs no decision
 * (DEV-278): what it says, where it came from, and two things it allows —
 * open the conversation, or say it was read.
 */
export function NoticeItemCard({
  item,
  onOpenMessage,
  pending,
  showOrigin,
  inItem,
  rowHeader,
  sourceLine,
}: {
  item: PendingItem;
  onOpenMessage: (item: PendingItem) => void;
  pending: Pick<PendingItems, "changeState">;
  showOrigin: boolean;
  inItem?: boolean;
  rowHeader?: PendingCardRowHeader;
  sourceLine: ReactNode;
}) {
  const { t } = useTranslation("pending");
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resolved = pendingResolved(item);
  const resolvedAt = item.resolvedAt || item.updatedAt;
  const note = (item.note || item.excerpt || item.title).trim();
  const isDigest = item.source === "digest";
  const isReminder = item.source === "reminder";
  const sourceKey = isReminder
    ? "source.reminder"
    : isDigest
      ? "source.digest"
      : "source.notice";
  const Icon = isReminder ? Bell : isDigest ? ScrollText : Info;
  const origin = pendingOrigin(
    item,
    t("page.untitled"),
    t("page.personal"),
    t("page.defaultAssistant"),
  );
  const dismiss = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await pending.changeState(item, "dismissed");
    } catch (reason) {
      setError(
        t("item.changeFailed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      standaloneClassName="grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-4 py-3.5 not-first:border-t not-first:border-line-soft max-[640px]:px-3"
      data-source={item.source}
      data-state={item.state}
      icon={
        <IconBox
          aria-hidden="true"
          className={resolved ? "opacity-60" : undefined}
          size="chat"
          tone={resolved ? "muted" : "brass"}
        >
          <Icon size={15} />
        </IconBox>
      }
    >
      <div className="grid min-w-0 gap-1.5">
        {!rowHeader && isDigest && item.title && item.title.trim() !== note ? (
          <p
            className={cn(
              "min-w-0 text-sm leading-[1.45] font-medium wrap-anywhere",
              resolved ? "text-ink-muted" : "text-ink",
            )}
            id={titleId}
          >
            {item.title}
          </p>
        ) : null}
        {rowHeader && note === item.title.trim() ? null : (
          <div
            className={cn(
              "min-w-0 text-sm leading-[1.45] wrap-anywhere",
              isDigest ? "whitespace-pre-line text-ink-muted" : undefined,
              resolved ? "text-ink-muted" : isDigest ? undefined : "text-ink",
            )}
            id={
              isDigest && item.title && item.title.trim() !== note
                ? undefined
                : titleId
            }
          >
            {inItem ? (
              <ClampedText clamp={3} tone="ink">
                {note}
              </ClampedText>
            ) : (
              note
            )}
          </div>
        )}
        {sourceLine}
        {rowHeader ? null : (
          <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
            {showOrigin ? (
              <span className="text-ink">
                {t(`item.origin.${origin.kind}`, { name: origin.name })}
              </span>
            ) : null}
            <span className="text-ink-muted">{t(sourceKey)}</span>
            {resolved ? (
              <time
                className="tabular-nums"
                dateTime={resolvedAt}
                title={fullWhen(resolvedAt)}
              >
                {t("item.resolved", {
                  state: t(`state.${item.state}`),
                  when: relativeWhen(resolvedAt),
                })}
              </time>
            ) : (
              <CompactTime at={item.createdAt} />
            )}
          </MetaLine>
        )}
        {!resolved ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {item.sessionId ? (
              <Button onClick={() => onOpenMessage(item)} size="sm">
                {t("item.openMessage")}
                <ArrowRight aria-hidden="true" size={14} />
              </Button>
            ) : null}
            <Button
              disabled={busy}
              onClick={() => void dismiss()}
              size="sm"
              variant="ghost"
            >
              <Check aria-hidden="true" size={14} />
              {t("item.gotIt")}
            </Button>
          </div>
        ) : null}
        {error ? <Alert size="compact" title={error} tone="error" /> : null}
      </div>
    </PendingCardFrame>
  );
}
