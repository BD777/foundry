import type { MouseEventHandler } from "react";
import { useTranslation } from "react-i18next";
import { Circle, CircleCheck, CircleMinus } from "lucide-react";
import type {
  PersonalAgentItem,
  PersonalAgentItemDeliverable,
  PersonalAgentItemDeliverableRef,
} from "@bd777/foundry-protocol";
import { ContextRow, ContextRowIcon } from "../../components/ui/context-card";
import { chatHref } from "../../lib/in-app-navigation";
import {
  distinctRefs,
  DocumentRefs,
  fileRefTarget,
} from "../../components/workspace/document-refs";
import { WorkspaceFileButton } from "../../components/workspace/workspace-file-preview";
import { awaitsAcceptance, uncheckedDelivery } from "./items-model";

export type OpenTrackedChat = (id: string, trigger: HTMLElement) => void;

const marks = {
  planned: { Icon: Circle, tone: "muted" },
  in_progress: { Icon: HalfCircle, tone: "warn" },
  delivered: { Icon: CircleCheck, tone: "green" },
  dropped: { Icon: CircleMinus, tone: "muted" },
} as const;

function HalfCircle({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" />
    </svg>
  );
}

export function DeliverableMark({
  state,
  bare = false,
}: {
  bare?: boolean;
  state: PersonalAgentItemDeliverable["state"];
}) {
  const { Icon, tone } = marks[state];
  return (
    <ContextRowIcon bare={bare} tone={tone}>
      <Icon size={bare ? 16 : 15} aria-hidden="true" />
    </ContextRowIcon>
  );
}

export function ItemReference({
  value,
  item,
  onOpenTrackedChat,
  chip,
}: {
  value: PersonalAgentItemDeliverableRef;
  item: PersonalAgentItem;
  onOpenTrackedChat?: OpenTrackedChat;
  chip?: boolean;
}) {
  const { t } = useTranslation("personalAgent");
  const label =
    value.label?.trim() ||
    (value.kind === "session" ? t("items.deliverables.sessionRef") : value.ref);
  const file = fileRefTarget(value);
  if (file) return <WorkspaceFileButton chip={chip} target={file} />;
  const linkClass = chip
    ? "max-w-full rounded-md bg-inset px-2 py-0.5 text-xs text-ink hover:underline wrap-anywhere"
    : "text-accent-dark underline decoration-line-strong underline-offset-2 hover:decoration-current wrap-anywhere";
  if (value.kind === "session") {
    const id = value.ref;
    const workspaceId =
      item.helpers.find((helper) => helper.sessionId === id)?.workspaceId ??
      item.plan?.workRefs?.find(
        (ref) => ref.kind === "session" && ref.id === id,
      )?.workspaceId;
    return (
      <a
        className={linkClass}
        href={chatHref(id, workspaceId)}
        rel="noopener"
        target={onOpenTrackedChat ? undefined : "_blank"}
        onClick={(event) => {
          if (
            !onOpenTrackedChat ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          onOpenTrackedChat(id, event.currentTarget);
        }}
      >
        {label}
      </a>
    );
  }
  if (value.kind !== "file" && /^https?:\/\//i.test(value.ref))
    return (
      <a
        className={linkClass}
        href={value.ref}
        rel="noopener noreferrer"
        target="_blank"
      >
        {label}
      </a>
    );
  return (
    <span title={value.label ? value.ref : undefined} className="wrap-anywhere">
      {label}
    </span>
  );
}

export function missingStandard(value: PersonalAgentItemDeliverable) {
  return value.text === value.doneWhen;
}

const criterionMarker = /^(?:[-*•·]|\d+[.)、])\s+/;

/**
 * doneWhen as its criteria: one per line, list markers removed. A single
 * line without a marker is prose and stays as written (undefined).
 */
export function deliverableCriteria(doneWhen: string): string[] | undefined {
  const lines = doneWhen
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2 && !criterionMarker.test(lines[0] ?? "")) return;
  return lines.map((line) => line.replace(criterionMarker, ""));
}

export function DeliverableCriteria({ doneWhen }: { doneWhen: string }) {
  const criteria = deliverableCriteria(doneWhen);
  if (!criteria) return doneWhen;
  return (
    <ul className="grid list-disc gap-1 ps-5 whitespace-normal marker:text-ink-faint">
      {criteria.map((criterion, index) => (
        <li key={index}>{criterion}</li>
      ))}
    </ul>
  );
}

export function DeliverableRow({
  value,
  onOpen,
}: {
  value: PersonalAgentItemDeliverable;
  onOpen: MouseEventHandler<HTMLButtonElement>;
}) {
  const { t } = useTranslation("personalAgent");
  const priority = uncheckedDelivery(value)
    ? "notVerified"
    : awaitsAcceptance(value)
      ? "awaitingAcceptance"
      : missingStandard(value)
        ? "missingStandard"
        : value.verification?.verdict === "failed"
          ? "failed"
          : value.verificationStale
            ? "stale"
            : value.acceptedAt
              ? "accepted"
              : undefined;
  const status = t(`items.deliverables.state.${value.state}`);
  return (
    <ContextRow className="items-start gap-2 px-0 py-1" onClick={onOpen}>
      <DeliverableMark bare state={value.state} />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <strong className="line-clamp-2 text-sm leading-snug font-normal whitespace-normal wrap-anywhere">
          {value.text}
        </strong>
        <span className="truncate text-xs leading-snug text-ink-faint">
          {priority
            ? t(`items.deliverables.review.${priority}`)
            : value.note
              ? t("items.deliverables.stateWithProgress", {
                  status,
                  note: value.note,
                })
              : status}
        </span>
      </span>
    </ContextRow>
  );
}

/**
 * A deliverable's documents under its sidebar row: its files, links and
 * pull requests as chips, so they open without the deliverables tab.
 */
export function DeliverableDocuments({
  value,
}: {
  value: PersonalAgentItemDeliverable;
}) {
  const { t } = useTranslation("conversation");
  const documents = distinctRefs(value.refs).filter(
    (ref) => ref.kind !== "session",
  );
  if (!documents.length) return null;
  return (
    <DocumentRefs
      className="ps-6"
      label={t("fileRef.documents", { count: documents.length })}
      refs={documents}
    />
  );
}
