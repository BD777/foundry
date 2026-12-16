import { lazy, Suspense, type ComponentProps } from "react";

// The cards pull in markdown, attachments and the lightbox; the shell needs
// them only where a request is shown. Each has its own boundary: a card that
// appears inside a page loads without blanking it.

const LoadedItemCard = lazy(() =>
  import("./pending-item-card").then((m) => ({ default: m.PendingItemCard })),
);
const LoadedItemCards = lazy(() =>
  import("./item-pending-cards").then((m) => ({ default: m.ItemPendingCards })),
);
const LoadedAttentionReply = lazy(() =>
  import("./item-pending-cards").then((m) => ({
    default: m.ItemAttentionReply,
  })),
);
const LoadedChatBar = lazy(() =>
  import("./pending-chat-bar").then((m) => ({ default: m.PendingChatBar })),
);

export function PendingItemCard(props: ComponentProps<typeof LoadedItemCard>) {
  return (
    <Suspense fallback={null}>
      <LoadedItemCard {...props} />
    </Suspense>
  );
}

export function ItemPendingCards(
  props: ComponentProps<typeof LoadedItemCards>,
) {
  return (
    <Suspense fallback={null}>
      <LoadedItemCards {...props} />
    </Suspense>
  );
}

export function ItemAttentionReply(
  props: ComponentProps<typeof LoadedAttentionReply>,
) {
  return (
    <Suspense fallback={null}>
      <LoadedAttentionReply {...props} />
    </Suspense>
  );
}

export function PendingChatBar(props: ComponentProps<typeof LoadedChatBar>) {
  return (
    <Suspense fallback={null}>
      <LoadedChatBar {...props} />
    </Suspense>
  );
}
