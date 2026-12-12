// The live store's browser: this tab's stream, its timers and whether the
// page is shown.

import { onStreamEvent, onStreamLifecycle } from "../stream";
import type { LiveEnvironment } from "./live-store";

function documentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

export const browserLiveEnvironment: LiveEnvironment = {
  stream: {
    onStreamEvent: (type, handler) => onStreamEvent(type, handler),
    onStreamLifecycle: (lifecycle) => onStreamLifecycle(lifecycle),
  },
  now: () => Date.now(),
  setTimer(run, ms) {
    const timer = setTimeout(run, ms);
    // A browser's timer is a number. Under Node (tests) a held entry's
    // timer must not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  },
  clearTimer: (timer) =>
    clearTimeout(timer as ReturnType<typeof setTimeout> | undefined),
  visibility: {
    visible: documentVisible,
    onChange(listener) {
      if (typeof document === "undefined") return () => undefined;
      // The page this listener was added to, even once it is gone.
      const page = document;
      page.addEventListener("visibilitychange", listener);
      return () => page.removeEventListener("visibilitychange", listener);
    },
  },
};
