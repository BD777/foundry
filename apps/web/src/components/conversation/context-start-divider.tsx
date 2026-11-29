import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "../../lib/cn";
import { Button } from "../ui/button";
import type { ConversationContextStart } from "./conversation-types";

const labelClass =
  "inline-flex min-w-0 max-w-[min(620px,100%)] flex-wrap items-center justify-center gap-x-1.5 gap-y-[3px] text-center text-xs leading-[1.45] text-ink-faint";

/**
 * Where a conversation went on in a fresh context (DEV-336): a divider that
 * says why in one line and opens to what carried over, as the compaction
 * divider does for a compacted context.
 */
export function ContextStartDivider({
  title,
  start,
}: {
  title: string;
  start: ConversationContextStart;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const expandable = Boolean(start.details?.length || start.note);
  const label = (
    <>
      <RotateCcw aria-hidden="true" size={13} />
      <strong className="font-[650]">{title}</strong>
      {start.facts ? <span className="tabular-nums">{start.facts}</span> : null}
    </>
  );
  return (
    <div className="my-1 grid w-full gap-2" data-open={open ? "true" : "false"}>
      <div className="grid grid-cols-[minmax(24px,1fr)_auto_minmax(24px,1fr)] items-center gap-2.5 text-ink-faint">
        <span aria-hidden="true" className="h-px bg-line" />
        {expandable ? (
          <Button
            aria-controls={open ? id : undefined}
            aria-expanded={open}
            className={cn(
              "h-auto min-h-[26px] px-2 py-0.5 hover:text-ink aria-expanded:text-ink",
              labelClass,
            )}
            onClick={() => setOpen(!open)}
            size="sm"
            title={start.toggleLabel}
            variant="ghost"
          >
            {label}
            {open ? (
              <ChevronDown aria-hidden="true" size={13} />
            ) : (
              <ChevronRight aria-hidden="true" size={13} />
            )}
          </Button>
        ) : (
          <span className={labelClass} role="note">
            {label}
          </span>
        )}
        <span aria-hidden="true" className="h-px bg-line" />
      </div>
      {open && expandable ? (
        <section
          aria-label={title}
          className="mx-auto grid w-full max-w-[min(620px,100%)] gap-2 rounded-xl bg-panel px-3 py-2.5 text-sm leading-[1.55] shadow-card"
          id={id}
        >
          {start.details?.length ? (
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
              {start.details.map((row) => (
                <div className="contents" key={row.label}>
                  <dt className="text-ink-faint">{row.label}</dt>
                  <dd className="wrap-anywhere text-ink">{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {start.note ? (
            <div className="grid gap-1">
              <span className="text-xs font-[650] text-ink-faint">
                {start.note.label}
              </span>
              <p className="max-h-[240px] overflow-auto wrap-anywhere whitespace-pre-wrap text-ink">
                {start.note.text}
              </p>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
