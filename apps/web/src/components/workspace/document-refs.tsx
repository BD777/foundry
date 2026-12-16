import type { PersonalAgentItemDeliverableRef } from "@bd777/foundry-protocol";
import { Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { chatHref } from "../../lib/in-app-navigation";
import {
  WorkspaceFileButton,
  type WorkspaceFileTarget,
} from "./workspace-file-preview";

/** A file reference the person can open: a file with its workspace. */
export function fileRefTarget(
  ref: PersonalAgentItemDeliverableRef,
): WorkspaceFileTarget | undefined {
  if (ref.kind !== "file" || !ref.workspaceId?.trim() || !ref.ref.trim())
    return undefined;
  return { workspaceId: ref.workspaceId, path: ref.ref, label: ref.label };
}

/** The references once each, by workspace and target, in their order. */
export function distinctRefs(
  refs: readonly PersonalAgentItemDeliverableRef[] | undefined,
): PersonalAgentItemDeliverableRef[] {
  const seen = new Set<string>();
  return (refs ?? []).filter((ref) => {
    const key = `${ref.kind}\u0000${ref.workspaceId ?? ""}\u0000${ref.ref.trim()}`;
    if (!ref.ref.trim() || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const chip =
  "inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-inset px-2 py-0.5 text-xs text-ink";
const chipLink = cn(
  chip,
  "hover:bg-control-ghost-hover hover:underline focus-visible:outline-2 focus-visible:outline-accent-line",
);

/**
 * One reference as a chip: a file opens its preview, a link or pull request
 * opens in a new tab, a session opens its chat. A file whose workspace is
 * unknown shows its name only.
 */
export function DocumentRefChip({
  value,
}: {
  value: PersonalAgentItemDeliverableRef;
}) {
  const target = fileRefTarget(value);
  if (target) return <WorkspaceFileButton chip target={target} />;
  const label =
    value.label?.trim() ||
    (value.kind === "file"
      ? value.ref.split("/").filter(Boolean).pop()
      : undefined) ||
    value.ref;
  const href =
    value.kind === "session"
      ? chatHref(value.ref)
      : /^https?:\/\//i.test(value.ref)
        ? value.ref
        : undefined;
  if (!href)
    return (
      <span className={chip} title={value.ref}>
        <span className="min-w-0 truncate">{label}</span>
      </span>
    );
  return (
    <a
      className={chipLink}
      href={href}
      rel="noopener noreferrer"
      target="_blank"
      title={value.ref}
    >
      <Link2 aria-hidden="true" className="flex-none" size={12} />
      <span className="min-w-0 truncate">{label}</span>
    </a>
  );
}

/** A labelled row of reference chips ("Read first"), or nothing. */
export function DocumentRefs({
  refs,
  label,
  className,
}: {
  refs: readonly PersonalAgentItemDeliverableRef[] | undefined;
  label?: string;
  className?: string;
}) {
  const { t } = useTranslation("conversation");
  const shown = distinctRefs(refs);
  if (!shown.length) return null;
  const heading = label ?? t("fileRef.readFirst");
  return (
    <div
      aria-label={heading}
      className={cn("flex min-w-0 flex-wrap items-center gap-1.5", className)}
      role="group"
    >
      <span className="text-xs font-semibold text-ink-muted">{heading}</span>
      {shown.map((ref) => (
        <DocumentRefChip
          key={`${ref.kind}:${ref.workspaceId ?? ""}:${ref.ref}`}
          value={ref}
        />
      ))}
    </div>
  );
}
