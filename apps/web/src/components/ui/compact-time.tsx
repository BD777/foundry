import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { compactWhen, fullWhen } from "../../lib/time-format";

/** Standalone timestamp metadata in a list row. */
export function CompactTime({
  at,
  className,
}: {
  at?: string;
  className?: string;
}) {
  useTranslation("common");
  const label = compactWhen(at);
  if (!label) return null;
  const title = fullWhen(at);
  return (
    <time
      aria-label={title}
      className={cn("whitespace-nowrap tabular-nums", className)}
      dateTime={at}
      title={title}
    >
      {label}
    </time>
  );
}
