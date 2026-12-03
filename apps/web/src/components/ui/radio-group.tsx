import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Circle, CircleDot } from "lucide-react";
import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn";
import { buttonVariants } from "./button";

export function RadioGroup({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      className={cn("grid min-w-0 gap-1.5", className)}
      {...props}
    />
  );
}

/** Covers a choice row while leaving its text disclosures independently operable. */
export function RadioGroupRow({
  className,
  ...props
}: Omit<
  ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item>,
  "children"
>) {
  return (
    <RadioGroupPrimitive.Item
      className={cn(
        buttonVariants({ size: "sm", variant: "choice" }),
        "group absolute inset-0 h-auto justify-end text-ink-muted",
        "data-[state=checked]:bg-accent-tint data-[state=checked]:hover:bg-accent-tint",
        className,
      )}
      {...props}
    >
      <Circle
        aria-hidden="true"
        className="group-data-[state=checked]:hidden"
        size={15}
      />
      <RadioGroupPrimitive.Indicator asChild>
        <CircleDot
          aria-hidden="true"
          className="text-(--fdy-info-text)"
          size={15}
        />
      </RadioGroupPrimitive.Indicator>
    </RadioGroupPrimitive.Item>
  );
}
