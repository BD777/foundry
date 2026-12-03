import { useTranslation } from "react-i18next";
import type { PendingItem } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { itemHref } from "../../lib/in-app-navigation";

/**
 * The open item an entry is stuck on. It can lead a fact line or sit above it.
 */
export function PendingItemRef({
  item,
  inline = false,
}: {
  item: PendingItem;
  inline?: boolean;
}) {
  const { t } = useTranslation("pending");
  if (!item.itemId) return null;
  const link = (
    <AppLink
      className={
        inline
          ? "min-w-0 truncate text-(--fdy-info-text) underline-offset-2 hover:underline focus-visible:underline"
          : "font-medium text-ink underline underline-offset-2 hover:text-brand"
      }
      href={itemHref(item.itemId)}
      title={item.itemText}
    >
      {t("item.itemRef", { text: item.itemText || item.itemId })}
    </AppLink>
  );
  return inline ? (
    link
  ) : (
    <p className="min-w-0 truncate text-2xs leading-[1.4]">{link}</p>
  );
}
