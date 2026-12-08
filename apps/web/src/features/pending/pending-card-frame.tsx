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
  questionHeading,
  menu,
  rowHeader,
  standaloneClassName,
  titleId,
  ...props
}: ComponentPropsWithoutRef<"article"> & {
  icon: ReactNode;
  questionHeading?: ReactNode;
  menu?: ReactNode;
  rowHeader?: PendingCardRowHeader;
  standaloneClassName: string;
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
          : questionHeading
            ? "overflow-hidden rounded-xl border border-line-soft bg-panel"
            : standaloneClassName,
      )}
    >
      {questionHeading && !rowHeader ? (
        <>
          <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 px-3 py-3 sm:px-4">
            {icon}
            {questionHeading}
            {menu}
          </div>
          {children}
        </>
      ) : (
        <>
          {rowHeader ? null : icon}
          {rowHeader ? questionHeading : null}
          {children}
          {rowHeader
            ? rowHeader.actions && menu
              ? createPortal(menu, rowHeader.actions)
              : null
            : menu}
        </>
      )}
    </article>
  );
}
