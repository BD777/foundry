import {
  Check,
  FileText,
  Link2,
  Pencil,
  ShieldCheck,
  UserRound,
} from "lucide-react";
import type { MouseEventHandler, ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
} from "@bd777/foundry-protocol";
import { MarkdownContent } from "../../components/conversation/markdown-content";
import { Badge, type BadgeProps } from "../../components/ui/badge";
import { FieldHint } from "../../components/ui/field";
import { Button } from "../../components/ui/button";
import { RowMenu, type RowMenuItem } from "../../components/ui/row-menu";
import { fullWhen } from "../../lib/time-format";
import { cn } from "../../lib/cn";
import {
  awaitsAcceptance,
  DeliverableMark,
  ItemReference,
  missingStandard,
  type OpenTrackedChat,
} from "./item-deliverable-presentation";
import { shortWhen } from "./items-model";

const verdictTone = {
  passed: "online",
  failed: "error",
  uncertain: "warn",
} as const;
const stateTone = {
  delivered: "online",
  in_progress: "warn",
  dropped: "neutral",
  planned: "neutral",
} as const;
export const deliverableCardClass =
  "grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-3 sm:p-4";

export function DeliverablePencil({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <Button
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      size="icon"
      variant="ghost"
    >
      <Pencil size={15} aria-hidden="true" />
    </Button>
  );
}

function CardTag({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: BadgeProps["tone"];
}) {
  return (
    <Badge dot={false} size="sm" tone={tone}>
      {children}
    </Badge>
  );
}

function DeliverableTime({ at }: { at: string }) {
  const { i18n } = useTranslation("personalAgent");
  return (
    <time dateTime={at} title={fullWhen(at)}>
      {shortWhen(at, i18n.language)}
    </time>
  );
}

function CardField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <dt className="text-xs font-medium text-ink-muted">{label}</dt>
      <dd className="text-sm whitespace-pre-wrap wrap-anywhere">{children}</dd>
    </div>
  );
}

function DraftLabel({ value }: { value: PersonalAgentItemDeliverable }) {
  const { t, i18n } = useTranslation("personalAgent");
  if (!value.createdAt || !value.createdBy)
    return t("items.deliverables.review.draft");
  return (
    <Trans
      ns="personalAgent"
      i18nKey={
        value.createdBy.kind === "person"
          ? "items.deliverables.review.draftByPerson"
          : "items.deliverables.review.draftByAssistant"
      }
      values={{ at: shortWhen(value.createdAt, i18n.language) }}
      components={{
        stamp: (
          <time dateTime={value.createdAt} title={fullWhen(value.createdAt)} />
        ),
      }}
    />
  );
}

export function DeliverableCard({
  item,
  value,
  disabled,
  onEdit,
  menu,
  onConfirm,
  onAccept,
  onReject,
  rejectionForm,
  onOpenTrackedChat,
}: {
  item: PersonalAgentItem;
  value: PersonalAgentItemDeliverable;
  disabled: boolean;
  onEdit?: MouseEventHandler<HTMLButtonElement>;
  menu: RowMenuItem[];
  onConfirm: () => void;
  onAccept: () => void;
  onReject: MouseEventHandler<HTMLButtonElement>;
  rejectionForm?: ReactNode;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const { verification, verificationStale } = value;
  const draft = !value.confirmedAt;
  const reviewable = !item.archivedAt;
  const needsReview = awaitsAcceptance(value);
  return (
    <article
      tabIndex={-1}
      className={cn(deliverableCardClass, draft && "border-dashed")}
    >
      <div className="flex min-w-0 items-start gap-2">
        <DeliverableMark state={value.state} />
        <h3 className="min-w-0 flex-1 self-center text-sm leading-snug font-semibold whitespace-pre-wrap text-ink wrap-anywhere">
          {value.text}
        </h3>
        {onEdit ? (
          <div className="flex shrink-0 items-center">
            <DeliverablePencil
              label={t("items.deliverables.editFor", { text: value.text })}
              disabled={disabled}
              onClick={onEdit}
            />
            <RowMenu
              label={t("items.detail.moreFor", { text: value.text })}
              disabled={disabled}
              items={menu}
            />
          </div>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        <CardTag tone={draft ? "brass" : "neutral"}>
          {draft ? (
            <DraftLabel value={value} />
          ) : (
            t("items.deliverables.review.confirmed")
          )}
        </CardTag>
        <CardTag tone={stateTone[value.state]}>
          {t(`items.deliverables.state.${value.state}`)}
        </CardTag>
        {verification ? (
          <CardTag
            tone={
              verificationStale ? "warn" : verdictTone[verification.verdict]
            }
          >
            <ShieldCheck size={12} aria-hidden="true" />
            {t(
              `items.deliverables.review.${verificationStale ? "stale" : verification.verdict}`,
            )}
          </CardTag>
        ) : null}
        {value.acceptedAt ? (
          <CardTag tone="online">
            <UserRound size={12} aria-hidden="true" />
            {t("items.deliverables.review.accepted")} ·{" "}
            <DeliverableTime at={value.acceptedAt} />
          </CardTag>
        ) : null}
      </div>
      <dl className="grid min-w-0 gap-2">
        <CardField label={t("items.deliverables.doneWhen")}>
          {missingStandard(value)
            ? t("items.deliverables.review.missingStandard")
            : value.doneWhen}
        </CardField>
        {value.note ? (
          <CardField label={t("items.deliverables.note")}>
            {value.note}
          </CardField>
        ) : null}
        {value.rejection ? (
          <CardField label={t("items.deliverables.rejectionRecord")}>
            {value.rejection}
            {value.rejectedAt ? (
              <>
                {" "}
                · <DeliverableTime at={value.rejectedAt} />
              </>
            ) : null}
          </CardField>
        ) : null}
      </dl>
      <DeliverableEvidence
        item={item}
        value={value}
        onOpenTrackedChat={onOpenTrackedChat}
      />
      {reviewable && (draft || needsReview) ? (
        <footer className="grid gap-2 border-t border-line pt-3">
          <div hidden={Boolean(rejectionForm)}>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {needsReview &&
              (verificationStale ||
                (verification && verification.verdict !== "passed")) ? (
                <FieldHint className="mt-0 mr-auto flex-1 basis-48">
                  {t("items.deliverables.acceptHint")}
                </FieldHint>
              ) : null}
              {draft && !needsReview ? (
                <FieldHint className="mt-0 mr-auto flex-1 basis-48">
                  {t("items.deliverables.confirmHint")}
                </FieldHint>
              ) : null}
              <div className="flex min-w-0 flex-wrap justify-end gap-2">
                {draft ? (
                  <Button
                    disabled={disabled}
                    size="sm"
                    variant={needsReview ? "secondary" : "primary"}
                    onClick={onConfirm}
                  >
                    <Check size={14} aria-hidden="true" />
                    {t("items.deliverables.confirm")}
                  </Button>
                ) : null}
                {needsReview ? (
                  <>
                    <Button
                      disabled={disabled}
                      size="sm"
                      variant="ghost"
                      onClick={onReject}
                    >
                      {t("items.deliverables.reject")}
                    </Button>
                    <Button
                      disabled={disabled}
                      size="sm"
                      variant="primary"
                      onClick={onAccept}
                    >
                      {t("items.deliverables.accept")}
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          </div>
          {rejectionForm}
        </footer>
      ) : null}
    </article>
  );
}

function EvidenceEntry({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2 text-sm wrap-anywhere">
      <span className="mt-0.5 shrink-0 text-ink-muted">{icon}</span>
      <div className="grid min-w-0 gap-1">{children}</div>
    </li>
  );
}

function DeliverableEvidence({
  item,
  value,
  onOpenTrackedChat,
}: {
  item: PersonalAgentItem;
  value: PersonalAgentItemDeliverable;
  onOpenTrackedChat?: OpenTrackedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const { verification, conclusion, refs } = value;
  const evidenceAt = value.evidenceUpdatedAt ?? value.deliveredAt;
  if (!conclusion && !refs?.length && !verification) return null;
  const reference = (ref: NonNullable<typeof refs>[number]) => (
    <ItemReference
      value={ref}
      item={item}
      onOpenTrackedChat={onOpenTrackedChat}
    />
  );
  const verificationEntry = verification ? (
    <EvidenceEntry icon={<ShieldCheck size={15} aria-hidden="true" />}>
      <h4 className="text-xs font-semibold">
        {t(`items.deliverables.review.${verification.verdict}`)}
        {value.verificationStale ? (
          <> · {t("items.deliverables.review.stale")}</>
        ) : null}
      </h4>
      <p className="text-xs whitespace-pre-wrap text-ink-muted">
        {verification.method}
      </p>
      <MarkdownContent variant="reading">
        {verification.conclusion}
      </MarkdownContent>
      {verification.refs?.length ? (
        <ul className="grid gap-0.5">
          {verification.refs.map((ref) => (
            <li key={JSON.stringify(ref)}>{reference(ref)}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-ink-muted">
        {reference({
          kind: "session",
          ref: verification.verifierSessionId,
          label: t("items.deliverables.verifierSession"),
        })}
        {" · "}
        <DeliverableTime at={verification.at} />
      </p>
    </EvidenceEntry>
  ) : null;
  const verificationFirst = Boolean(
    verification && evidenceAt && verification.at < evidenceAt,
  );
  return (
    <ul
      aria-label={t("items.deliverables.evidence")}
      className="grid min-w-0 gap-3 rounded-lg bg-panel p-3"
    >
      {verificationFirst ? verificationEntry : null}
      {conclusion ? (
        <EvidenceEntry icon={<FileText size={15} aria-hidden="true" />}>
          <h4 className="text-xs font-semibold text-ink-muted">
            {t("items.deliverables.conclusion")}
          </h4>
          <MarkdownContent variant="reading">{conclusion}</MarkdownContent>
          {evidenceAt ? (
            <span className="text-xs text-ink-muted">
              <DeliverableTime at={evidenceAt} />
            </span>
          ) : null}
        </EvidenceEntry>
      ) : null}
      {refs?.map((ref) => (
        <EvidenceEntry
          key={JSON.stringify(ref)}
          icon={<Link2 size={15} aria-hidden="true" />}
        >
          {reference(ref)}
        </EvidenceEntry>
      ))}
      {!verificationFirst ? verificationEntry : null}
    </ul>
  );
}
