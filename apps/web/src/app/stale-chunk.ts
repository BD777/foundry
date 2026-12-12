// A page loads a chunk of code the first time it shows a view. After a
// deploy, the chunks of the build this tab runs are gone: the fetch fails,
// and only the new build's index.html knows the new names. That is a stale
// build, handled as deployed-build.tsx handles one: the tab reloads into the
// deployed build, unless that loses what the person typed (the view's error
// boundary then offers the reload, error-boundary-policy.ts).

import { requiresPageReload } from "../lib/error-boundary-policy";
import { runningBuild } from "../lib/web-build";
import { pageHoldsWork } from "./deployed-build";

/** Where a tab notes the build it reloaded for, to reload once per build. */
const reloadedForKey = "foundry.reloadedForStaleChunk";

export interface StaleChunkEnvironment {
  /** The build this page runs; undefined on the Vite dev server. */
  running: string | undefined;
  holdsWork: () => boolean;
  /** Where the build already reloaded for is kept, per tab. */
  storage: Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
}

function browserEnvironment(): StaleChunkEnvironment {
  return {
    running: runningBuild(),
    holdsWork: () => pageHoldsWork(document),
    storage: sessionStorage,
    reload: () => location.reload(),
  };
}

/**
 * Reloads the tab into the deployed build; false when it did not: the dev
 * server has no builds, the page holds typed text, or this build already
 * reloaded once (the reload got the same stale page: a cache in between).
 */
export function reloadForStaleChunk(
  environment: StaleChunkEnvironment = browserEnvironment(),
): boolean {
  const { running, holdsWork, storage, reload } = environment;
  if (!running || holdsWork()) return false;
  if (storage.getItem(reloadedForKey) === running) return false;
  storage.setItem(reloadedForKey, running);
  reload();
  return true;
}

/**
 * Passes a failed dynamic import on: a stale chunk reloads the tab (the
 * returned promise never settles, so the view shows nothing meanwhile), any
 * other failure goes on to the view's error boundary.
 */
export function recoverStaleChunk(
  error: unknown,
  environment?: StaleChunkEnvironment,
): Promise<never> {
  const message = error instanceof Error ? error.message : "";
  if (requiresPageReload(message) && reloadForStaleChunk(environment)) {
    return new Promise<never>(() => undefined);
  }
  return Promise.reject(error);
}

/**
 * Vite reports a chunk (or its stylesheet) that failed to preload before the
 * import itself fails; the page reloads then, and the import's own failure is
 * not raised on the way out.
 */
export function watchStaleChunks(target: Window = window): () => void {
  const onPreloadError = (event: Event) => {
    if (reloadForStaleChunk()) event.preventDefault();
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}
