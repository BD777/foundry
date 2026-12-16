import { useId, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Bell,
  Check,
  CircleCheck,
  Info,
  ScrollText,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { QuestionProse } from "../../components/conversation/question-fields";
import { DocumentRefs } from "../../components/workspace/document-refs";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { CompactTime } from "../../components/ui/compact-time";
import { compactWhen, fullWhen } from "../../lib/time-format";

import { pendingResolved, pendingStatusKey } from "./pending-model";
import type { PendingItems } from "./use-pending-items";

import {
  PendingCardBody,
  PendingCardFrame,
  PendingCardHeader,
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
  rowHeader,
  sourceLine,
}: {
  item: PendingItem;
  onOpenMessage: (item: PendingItem) => void;
  pending: Pick<PendingItems, "changeState">;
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
  const isItemDone = item.source === "item_done";
  const sourceKey = isItemDone
    ? "source.item_done"
    : isReminder
      ? "source.reminder"
      : isDigest
        ? "source.digest"
        : "source.notice";
  const Icon = isItemDone
    ? CircleCheck
    : isReminder
      ? Bell
      : isDigest
        ? ScrollText
        : Info;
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
  const heading = (
    <PendingCardHeader
      titleId={titleId}
      title={
        isItemDone && item.title.trim()
          ? item.title
          : isDigest && item.title.trim() !== note
            ? item.title
            : t(sourceKey)
      }
      rowHeader={rowHeader}
      sourceLine={sourceLine}
      status={
        <Badge
          dot={false}
          size="xs"
          tone={!resolved && isItemDone ? "online" : "neutral"}
        >
          {t(
            resolved
              ? pendingStatusKey(item)
              : isItemDone
                ? "item.doneNoticeStatus"
                : "item.noticeStatus",
          )}
        </Badge>
      }
    />
  );
  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      heading={heading}
      data-source={item.source}
      data-state={item.state}
      icon={
        <IconBox
          aria-hidden="true"
          className={resolved ? "opacity-60" : undefined}
          size="chat"
          tone={resolved ? "muted" : isItemDone ? "green" : "brass"}
        >
          <Icon size={15} />
        </IconBox>
      }
    >
      <PendingCardBody
        rowHeader={rowHeader}
        actions={
          !resolved ? (
            <>
              {item.sessionId || item.itemId ? (
                <Button
                  onClick={() => {
                    if (isItemDone) {
                      void pending
                        .changeState(item, "dismissed")
                        .catch(() => {});
                    }
                    onOpenMessage(item);
                  }}
                  size="sm"
                >
                  {t(item.sessionId ? "item.openMessage" : "item.openItem")}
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
            </>
          ) : null
        }
        meta={
          rowHeader ? null : (
            <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
              {resolved ? (
                <time
                  className="tabular-nums"
                  dateTime={resolvedAt}
                  title={fullWhen(resolvedAt)}
                >
                  {t("item.resolved", {
                    state: t(`state.${item.state}`),
                    when: compactWhen(resolvedAt),
                  })}
                </time>
              ) : (
                <CompactTime at={item.createdAt} />
              )}
            </MetaLine>
          )
        }
      >
        <QuestionProse
          clamp={isItemDone ? 4 : 3}
          moreLabel={t("item.showMore")}
          size="sm"
        >
          {note}
        </QuestionProse>
        {isItemDone && item.refs?.length ? (
          <DocumentRefs label={t("item.deliveredRefs")} refs={item.refs} />
        ) : null}
        {error ? <Alert size="compact" title={error} tone="error" /> : null}
      </PendingCardBody>
    </PendingCardFrame>
  );
}
