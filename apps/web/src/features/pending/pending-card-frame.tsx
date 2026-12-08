import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";

export interface PendingCardRowHeader {
  id: string;
  actions: HTMLElement | null;
}

/** In Details the disclosure row supplies the title, icon and action slot. */
export function PendingCardFrame({
  children,
  className,
  icon,
  heading,
  menu,
  rowHeader,
  titleId,
  ...props
}: ComponentPropsWithoutRef<"article"> & {
  icon: ReactNode;
  heading: ReactNode;
  menu?: ReactNode;
  rowHeader?: PendingCardRowHeader;
  titleId: string;
}) {
  return (
    <article
      {...props}
      aria-labelledby={rowHeader?.id ?? titleId}
      className={cn(
        "fdy-pending-item grid min-w-0 items-start",
        className,
        rowHeader
          ? "grid-cols-1 py-2 ps-11 pe-1.5"
          : "overflow-hidden rounded-xl border border-line-soft bg-panel",
      )}
    >
      {!rowHeader ? (
        <>
          <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 px-3 py-3 sm:px-4">
            {icon}
            {heading}
            {menu}
          </div>
          {children}
        </>
      ) : (
        <>
          {heading}
          {children}
          {rowHeader.actions && menu
            ? createPortal(menu, rowHeader.actions)
            : null}
        </>
      )}
    </article>
  );
}

export function PendingCardHeader({
  title,
  titleId,
  sourceLine,
  status,
  rowHeader,
}: {
  title: string;
  titleId: string;
  sourceLine?: ReactNode;
  status?: ReactNode;
  rowHeader?: PendingCardRowHeader;
}) {
  return (
    <div className="grid min-w-0 gap-0.5">
      {!rowHeader || status ? (
        <div className="flex min-w-0 items-start gap-2">
          {rowHeader ? null : (
            <strong
              className="fdy-pending-item-title line-clamp-2 min-w-0 text-md leading-snug font-[650] text-ink wrap-anywhere"
              id={titleId}
              title={title}
            >
              {title}
            </strong>
          )}
          {status}
        </div>
      ) : null}
      {sourceLine}
    </div>
  );
}

export function PendingCardBody({
  children,
  actions,
  meta,
  rowHeader,
}: {
  children?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
  rowHeader?: PendingCardRowHeader;
}) {
  return (
    <div
      className={cn("grid min-w-0 gap-2.5", !rowHeader && "px-3 pb-3 sm:px-4")}
    >
      {children}
      {actions ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {actions}
        </div>
      ) : null}
      {meta}
    </div>
  );
}
