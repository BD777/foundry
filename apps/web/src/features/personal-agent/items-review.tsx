import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalAgentItemReport } from "@bd777/foundry-protocol";
import { capturePersonalAgentInbox } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { EmptyState } from "../../components/ui/empty-state";
import { Skeleton } from "../../components/ui/loading";
import { serverErrorText } from "../../lib/errors";
import { ItemListSection, type ItemsListProps } from "./items-list";
import { reportMarkdown, type ReportLabels } from "./items-model";

interface ItemsReviewProps extends Omit<ItemsListProps, "items" | "narrowed"> {
  assistantId?: string;
  report?: PersonalAgentItemReport;
  error: string;
  /** The date interval used in the Markdown export. */
  rangeLabel: string;
  /** Short period name for the on-screen counts. */
  periodLabel: string;
  onAsked: () => void;
}

export function ItemsReview({
  assistantId,
  report,
  error,
  rangeLabel,
  periodLabel,
  onAsked,
  ...listProps
}: ItemsReviewProps) {
  const { t } = useTranslation("personalAgent");
  const [copied, setCopied] = useState(false);
  const [asking, setAsking] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const groups = report?.groups.filter((group) => group.items.length > 0) ?? [];
  const summary = groups
    .map(({ kind }) =>
      t(`items.review.counts.${kind}`, { count: report?.counts[kind] }),
    )
    .join(" · ");
  const labels: ReportLabels = {
    title: t("items.review.title"),
    range: rangeLabel,
    summary,
    groups: {
      done: t("items.review.groups.done"),
      new: t("items.review.groups.new"),
      movedForward: t("items.review.groups.movedForward"),
      dropped: t("items.review.groups.dropped"),
    },
    owners: {
      person: t("items.card.you"),
      assistant: t("items.owner.assistant"),
    },
    updated: t("items.review.updated"),
    closed: t("items.review.closed"),
    empty: t("items.review.empty"),
  };

  const copy = async () => {
    if (!report) return;
    setActionError("");
    try {
      await navigator.clipboard.writeText(reportMarkdown(report, labels));
      setCopied(true);
    } catch (reason) {
      setActionError(serverErrorText(reason));
    }
  };

  const ask = async () => {
    if (!report) return;
    setAsking(true);
    setActionError("");
    try {
      await capturePersonalAgentInbox(assistantId, {
        text: `${t("items.review.askText")}\n\n${reportMarkdown(report, labels)}`,
        messageId: crypto.randomUUID(),
      });
      onAsked();
    } catch (reason) {
      setActionError(serverErrorText(reason));
    } finally {
      setAsking(false);
    }
  };

  const empty = Boolean(report && groups.length === 0);
  const emptyReason = empty ? t("items.review.nothingToSummarise") : undefined;
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
      {error ? (
        <Alert title={t("items.review.loadFailed")} tone="error">
          {error}
        </Alert>
      ) : null}
      {!report && !error ? <Skeleton label={t("loading")} rows={3} /> : null}
      {summary ? (
        <p className="text-xs text-ink-muted wrap-anywhere">
          {t("items.review.summary", { period: periodLabel, counts: summary })}
        </p>
      ) : null}
      {empty ? (
        <EmptyState
          body={t("items.review.emptyBody")}
          role="status"
          size="pane"
          title={t("items.review.emptyTitle")}
        />
      ) : null}
      {groups.map(({ kind, items }) => (
        <ItemListSection
          {...listProps}
          heading={t("items.review.groupHeading", {
            group: labels.groups[kind],
            count: items.length,
          })}
          items={items}
          key={kind}
          label={labels.groups[kind]}
        />
      ))}
      {actionError ? (
        <Alert title={t("items.review.actionFailed")} tone="error">
          {actionError}
        </Alert>
      ) : null}
      <div className="flex min-w-0 flex-wrap gap-2">
        <Button
          disabled={!report || empty}
          disabledReason={emptyReason}
          onClick={() => void copy()}
          size="sm"
          variant="secondary"
        >
          {copied ? t("items.review.copied") : t("items.review.copy")}
        </Button>
        <Button
          disabled={!report || empty || asking}
          disabledReason={emptyReason}
          onClick={() => void ask()}
          size="sm"
          variant="secondary"
        >
          {t("items.review.ask")}
        </Button>
      </div>
    </div>
  );
}
