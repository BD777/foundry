import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn";
import {
  runtimeDescriptor,
  type RuntimeKind,
  type RuntimeMeta,
} from "./runtime-registry";

export type { RuntimeKind, RuntimeMeta };

export function runtimeMeta(runtime: RuntimeKind): RuntimeMeta {
  return runtimeDescriptor(runtime);
}

/*
 * The runtime's mark: its initials on the product's own colour. Provider
 * identities keep fixed colours (the --fdy-brand-* tokens) in both themes.
 */
export const runtimeMarkVariants = cva(
  "fdy-runtime-mark inline-flex items-center justify-center rounded-xs text-2xs leading-none font-bold text-(--fdy-brand-on-color)",
  {
    variants: {
      runtime: {
        claude:
          "bg-linear-150/srgb from-(--fdy-brand-claude-start) to-(--fdy-brand-claude-end)",
        codex:
          "bg-linear-150/srgb from-(--fdy-brand-codex-start) to-(--fdy-brand-codex-end)",
        antigravity: "bg-accent",
        mock: "bg-(--fdy-media-surface)",
      },
      size: {
        chat: "size-5.5 rounded-sm",
        lg: "size-8 rounded-md text-md leading-none",
        sm: "size-3.5",
        md: "size-4.75 min-w-4.75",
      },
    },
    compoundVariants: [
      { runtime: "codex", size: "lg", className: "text-sm leading-none" },
    ],
    defaultVariants: {
      size: "md",
    },
  },
);

export interface RuntimeMarkProps
  extends
    HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof runtimeMarkVariants> {
  runtime: RuntimeKind;
}

export function RuntimeMark({
  className,
  runtime,
  size,
  ...props
}: RuntimeMarkProps) {
  return (
    <span
      className={cn(runtimeMarkVariants({ runtime, size }), className)}
      {...props}
    >
      {runtimeMeta(runtime).mark}
    </span>
  );
}
