import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "../../lib/cn";
import {
  menuContentClass,
  menuItemClass,
  menuLabelClass,
  menuSeparatorClass,
} from "./menu-styles";

/*
 * shadcn/ui's DropdownMenu on Radix (menu role, arrows, typeahead, Escape and
 * focus return), looking like Beautiful UI's overlay menu.
 */
export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuPortal = DropdownMenuPrimitive.Portal;
export const DropdownMenuGroup = DropdownMenuPrimitive.Group;
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

export function DropdownMenuContent({
  className,
  sideOffset = 6,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        collisionPadding={12}
        sideOffset={sideOffset}
        {...props}
        className={cn(menuContentClass("dropdown-menu"), className)}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>) {
  return (
    <DropdownMenuPrimitive.Item
      {...props}
      className={cn(menuItemClass, className)}
    />
  );
}

export function DropdownMenuLabel({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      {...props}
      className={cn(menuLabelClass, className)}
    />
  );
}

export function DropdownMenuSeparator({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      {...props}
      className={cn(menuSeparatorClass, className)}
    />
  );
}

/** A choice of a radio group: the chosen one carries a check before its label. */
export function DropdownMenuRadioItem({
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      {...props}
      className={cn(menuItemClass, className)}
    >
      <MenuItemCheck>
        <DropdownMenuPrimitive.ItemIndicator>
          <Check size={14} />
        </DropdownMenuPrimitive.ItemIndicator>
      </MenuItemCheck>
      <span className="min-w-0 flex-1">{children}</span>
    </DropdownMenuPrimitive.RadioItem>
  );
}

/** An on/off entry: a check before its label while it is on. */
export function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      {...props}
      className={cn(menuItemClass, className)}
    >
      <MenuItemCheck>
        <DropdownMenuPrimitive.ItemIndicator>
          <Check size={14} />
        </DropdownMenuPrimitive.ItemIndicator>
      </MenuItemCheck>
      <span className="min-w-0 flex-1">{children}</span>
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function MenuItemCheck({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex w-4 flex-none items-center justify-center text-ink-muted"
    >
      {children}
    </span>
  );
}
