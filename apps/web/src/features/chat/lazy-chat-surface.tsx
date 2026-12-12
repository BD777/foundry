import { lazy, Suspense } from "react";
import type { ChatSurfaceProps } from "./chat-surface-types";

export type { ChatSurfaceProps };

const loadChatSurface = () => import("./chat-surface");

const LoadedChatSurface = lazy(() =>
  loadChatSurface().then((m) => ({ default: m.ChatSurface })),
);

/**
 * The conversation page's body, fetched when a chat is first shown. It has its
 * own boundary: a chat embedded in a dialog loads without blanking the page
 * behind it.
 */
export function ChatSurface(props: ChatSurfaceProps) {
  return (
    <Suspense fallback={null}>
      <LoadedChatSurface {...props} />
    </Suspense>
  );
}

/** Starts fetching the conversation page, ahead of showing it. */
export function preloadChatSurface(): Promise<unknown> {
  return loadChatSurface();
}
