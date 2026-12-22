import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Reply,
} from "lucide-react";
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentHomeReport,
  PersonalAgentItemDeliverableRef,
  PersonalAgentItemReportDelivery,
  PersonalAgentReportNotice,
} from "@bd777/foundry-protocol";
import { QuestionProse } from "../../components/conversation/question-fields";
import { DocumentRefs } from "../../components/workspace/document-refs";
import { AppLink } from "../../components/ui/app-link";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/field";
import { itemHref } from "../../lib/in-app-navigation";

/**
 * One report to the person (PA-36): made by an item's conversation, or by
 * Foundry itself (PA-37: a reminder, an item needing attention, or the daily
 * digest, which is about no item: itemId "").
 */
export interface ItemReportView {
  id: string;
  itemId: string;
  itemTitle: string;
  at: string;
  note: string;
  refs?: PersonalAgentItemDeliverableRef[];
  /** The person's replies to it, sent to the item's conversation. */
  replies?: PersonalAgentHomeReport["replies"];
  /** Where Foundry delivered it. */
  deliveredTo?: PersonalAgentItemReportDelivery;
  /** The turn that made it: its session and input ids, joined by a colon. */
  turn?: string;
  /** Who wrote it: the item's conversation (absent) or Foundry. */
  author?: "foundry";
  /** What Foundry's own report is. */
  notice?: PersonalAgentReportNotice;
}

/**
 * A report as a message of the conversation: signed with the item it is
 * about and linking to it (Foundry's own also say they are Foundry's and
 * what they are), the words clamped, the documents it points to. On the
 * Assistant home a report about an item offers a reply that goes to the
 * item's conversation, and says where earlier replies went.
 */
export function ItemReportMessage({
  report,
  onReply,
  signed = true,
  compact = false,
  homeHref,
}: {
  report: ItemReportView;
  /**
   * Made in a turn whose reply is shown: a marker that says it reached the
   * person, the report itself one click away.
   */
  compact?: boolean;
  /** The Assistant home, where a report delivered there is read. */
  homeHref?: string;
  /** Sends the person's reply to the item's conversation (the home only). */
  onReply?: (report: ItemReportView, text: string) => Promise<void>;
  /** Names the item it is from; its own conversation needs no signature. */
  signed?: boolean;
}) {
  const { t } = useTranslation("personalAgent");
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fieldId = useId();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const replies = report.replies ?? [];
  const reply = report.itemId ? onReply : undefined;
  const byFoundry = report.author === "foundry";
  const noticeLabel =
    report.notice === "reminder"
      ? t("report.noticeReminder")
      : report.notice === "digest"
        ? t("report.noticeDigest")
        : report.notice === "item_attention"
          ? t("report.noticeItemAttention")
          : "";
  const foundryLabel = [t("report.foundry"), noticeLabel]
    .filter(Boolean)
    .join(" · ");

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !reply || busy) return;
    setBusy(true);
    setError("");
    try {
      await reply(report, text);
      setDraft("");
      setReplying(false);
    } catch {
      setError(t("report.replyFailed"));
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      void submit();
    } else if (event.key === "Escape") {
      setReplying(false);
    }
  }

  const body = (
    <>
      <QuestionProse
        clamp={8}
        moreLabel={t("report.showMore")}
        size="sm"
        tone="ink"
      >
        {report.note}
      </QuestionProse>
      {report.refs?.length ? (
        <DocumentRefs label={t("report.refs")} refs={report.refs} />
      ) : null}
    </>
  );

  if (compact)
    return (
      <div
        className="grid min-w-0 gap-2"
        data-item-report={report.id}
        data-report-compact=""
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-xs text-ink-muted">
          <Button
            aria-controls={bodyId}
            aria-expanded={expanded}
            className="text-ink-muted hover:text-ink"
            onClick={() => setExpanded((open) => !open)}
            size="inline"
            variant="ghost"
          >
            {expanded ? (
              <ChevronDown aria-hidden="true" size={12} />
            ) : (
              <ChevronRight aria-hidden="true" size={12} />
            )}
            {t("report.reported")}
          </Button>
          {report.deliveredTo === "home" && homeHref ? (
            <>
              <span aria-hidden="true">·</span>
              <AppLink
                className="text-ink-muted underline-offset-2 hover:text-brand hover:underline"
                href={homeHref}
              >
                {t("report.seeOnHome")}
              </AppLink>
            </>
          ) : report.deliveredTo === "feishu" ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{t("report.sentToFeishu")}</span>
            </>
          ) : null}
        </div>
        {expanded ? (
          <div className="grid min-w-0 gap-2" id={bodyId}>
            {body}
          </div>
        ) : null}
      </div>
    );

  return (
    <div
      className="grid min-w-0 gap-2"
      data-item-report={report.id}
      data-report-author={byFoundry ? "foundry" : "item"}
      data-report-notice={report.notice}
    >
      {signed ? (
        <ItemSignature
          itemId={report.itemId}
          itemTitle={report.itemTitle}
          label={byFoundry ? foundryLabel : t("report.from")}
          separated={byFoundry}
        />
      ) : (
        <div className="text-xs font-medium text-ink-muted">
          {byFoundry ? foundryLabel : t("report.toPerson")}
        </div>
      )}
      {body}
      {replies.length ? (
        <div
          className="flex min-w-0 items-start gap-1.5 text-xs text-ink-muted"
          data-report-replied=""
        >
          <CornerDownRight
            aria-hidden="true"
            className="mt-[3px] flex-none text-ink-faint"
            size={12}
          />
          <span className="min-w-0">
            {t("report.replied", { count: replies.length })}{" "}
            <AppLink
              className="font-medium text-ink underline-offset-2 hover:text-brand hover:underline"
              href={itemHref(report.itemId)}
            >
              {t("report.openConversation")}
            </AppLink>
          </span>
        </div>
      ) : null}
      {reply && !replying ? (
        <div>
          <Button
            aria-label={t("report.replyTo", { title: report.itemTitle })}
            onClick={() => setReplying(true)}
            size="sm"
            variant="ghost"
          >
            <Reply aria-hidden="true" size={14} />
            {t("report.reply")}
          </Button>
        </div>
      ) : null}
      {reply && replying ? (
        <form
          className="grid min-w-0 gap-2 rounded-md bg-panel-soft p-2"
          onSubmit={(event) => void submit(event)}
        >
          <label className="text-xs text-ink-muted" htmlFor={fieldId}>
            {t("report.replyLabel", { title: report.itemTitle })}
          </label>
          <Textarea
            autoFocus
            autoGrow
            disabled={busy}
            id={fieldId}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("report.replyPlaceholder")}
            tone="boxed"
            value={draft}
          />
          {error ? <Alert size="compact" title={error} tone="error" /> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              disabled={busy}
              onClick={() => setReplying(false)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("report.cancel")}
            </Button>
            <Button disabled={busy || !draft.trim()} size="sm" type="submit">
              {t("report.send")}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

/**
 * What a message from an item on the Assistant home is signed with: what it
 * is, and the item it comes from, linking to it (a report, PA-36; a
 * question, PA-40).
 */
export function ItemSignature({
  itemId,
  itemTitle,
  label,
  separated = false,
}: {
  itemId?: string;
  itemTitle: string;
  label: string;
  /** A dot between the label and the item (the label is not "from"). */
  separated?: boolean;
}) {
  const { t } = useTranslation("personalAgent");
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 text-xs text-ink-muted">
      <span className="flex-none">{label}</span>
      {itemId ? (
        <>
          {separated ? <span aria-hidden="true">·</span> : null}
          <AppLink
            className="flex min-w-0 items-center gap-1 font-medium text-ink underline-offset-2 hover:text-brand hover:underline"
            href={itemHref(itemId)}
            title={t("report.openItem", { title: itemTitle })}
          >
            <span className="min-w-0 truncate">{itemTitle}</span>
            <ArrowRight
              aria-hidden="true"
              className="flex-none text-ink-faint"
              size={12}
            />
          </AppLink>
        </>
      ) : null}
    </div>
  );
}

/** The excerpt of a report a reply quotes. */
export function reportQuote(note: string): string {
  const limit = 400;
  const text = note.trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}
