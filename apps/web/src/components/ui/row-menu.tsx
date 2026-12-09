export * from "./row-menu-parts";
import { DropdownMenuSurface, DropdownMenuEntry } from "./row-menu-parts";
import {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { Button } from "./button";
import { Dialog } from "./dialog";

export interface RowMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  reason?: string;
  tone?: "default" | "danger";
  onSelect: () => void;
  /** Asks first, saying what happens: for actions that cannot be undone. */
  confirm?: { title: string; body: string; action: string };
}

/**
 * A row's less frequent actions behind one "…" button. An item runs once the
 * menu has closed and focus is back on the button, so a dialog it opens
 * returns focus there. An item with `confirm` first opens a dialog that says
 * what it does.
 *
 * `disabled` disables the items while an action runs; the button stays
 * focusable, so keyboard focus is not dropped to the page right after the
 * person chose an action from it.
 */
export function RowMenu({
  label,
  items,
  disabled = false,
  triggerRef,
  compact = false,
  triggerClassName,
  triggerTabIndex,
}: {
  /** The button's accessible name, e.g. "Actions for <row>". */
  label: string;
  items: RowMenuItem[];
  disabled?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  /** A square 24px button, for a dense row such as a file tree's. */
  compact?: boolean;
  /** Placement or visibility of the button within its row. */
  triggerClassName?: string;
  /** -1 when the row has its own keyboard path to the menu. */
  triggerTabIndex?: number;
}) {
  const { t } = useTranslation("common");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const chosen = useRef<RowMenuItem | undefined>(undefined);
  const [confirming, setConfirming] = useState<RowMenuItem>();
  if (items.length === 0) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={label}
            className={cn(
              "flex-none",
              compact && "size-6 px-0",
              triggerClassName,
            )}
            ref={(element) => {
              trigger.current = element;
              if (typeof triggerRef === "function") triggerRef(element);
              else if (triggerRef) triggerRef.current = element;
            }}
            size="sm"
            tabIndex={triggerTabIndex}
            variant="ghost"
          >
            <MoreHorizontal size={compact ? 15 : 17} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuSurface
            align="end"
            collisionPadding={12}
            onCloseAutoFocus={(event) => {
              const item = chosen.current;
              chosen.current = undefined;
              if (!item) return;
              event.preventDefault();
              trigger.current?.focus();
              if (item.confirm) setConfirming(item);
              else item.onSelect();
            }}
            sideOffset={6}
          >
            {items.map((item) => (
              <DropdownMenuEntry
                icon={item.icon}
                reserveIcon={items.some((entry) => Boolean(entry.icon))}
                tone={item.tone}
                reason={item.reason}
                disabled={disabled || item.disabled}
                key={item.key}
                onSelect={() => {
                  chosen.current = item;
                }}
              >
                {item.confirm ? `${item.label}…` : item.label}
              </DropdownMenuEntry>
            ))}
          </DropdownMenuSurface>
        </DropdownMenuPortal>
      </DropdownMenu>
      <Dialog
        description={confirming?.confirm?.body ?? ""}
        footer={
          <>
            <Button
              onClick={() => setConfirming(undefined)}
              variant="secondary"
            >
              {t("actions.cancel")}
            </Button>
            <Button
              onClick={() => {
                const item = confirming;
                setConfirming(undefined);
                item?.onSelect();
              }}
              variant="primary"
            >
              {confirming?.confirm?.action}
            </Button>
          </>
        }
        layout="compact"
        onClose={() => setConfirming(undefined)}
        open={Boolean(confirming)}
        returnFocusTo={trigger.current}
        title={confirming?.confirm?.title ?? ""}
      />
    </>
  );
}
