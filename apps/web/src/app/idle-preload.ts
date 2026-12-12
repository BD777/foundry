// Once the first screen is up and the browser is idle, the other pages' code
// loads in the background, one page at a time, so switching to a page that
// was not preloaded on intent (a keyboard shortcut, a tap, a link followed in
// code) is as instant as it was when everything shipped in one file. A page's
// vendor chunks (markdown, lists) come with the first page that needs them.

import { pageViews, preloadPage } from "./lazy-pages";
import type { NavView } from "../lib/routes";

/** Wait after the page loaded before the first page, then between pages. */
export const idlePreloadDelayMs = 3_000;

export interface IdlePreloadEnvironment {
  views: readonly NavView[];
  preload: (view: NavView) => Promise<void>;
  /** Runs `task` when the browser is idle (or soon, where it cannot tell). */
  whenIdle: (task: () => void) => void;
  /** Runs `task` after `ms`. */
  later: (task: () => void, ms: number) => void;
  /** The person asked the browser to save data: nothing loads ahead. */
  saveData: boolean;
}

function browserEnvironment(): IdlePreloadEnvironment {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection;
  return {
    views: pageViews,
    preload: preloadPage,
    whenIdle: (task) =>
      typeof requestIdleCallback === "function"
        ? requestIdleCallback(task, { timeout: 10_000 })
        : setTimeout(task, 1_000),
    later: (task, ms) => void setTimeout(task, ms),
    saveData: connection?.saveData === true,
  };
}

/**
 * Preloads every page once, idle, one at a time; returns when the last one
 * settled (the entry point never waits for it).
 */
export function startIdlePreload(
  environment: IdlePreloadEnvironment = browserEnvironment(),
): Promise<void> {
  if (environment.saveData) return Promise.resolve();
  const { later, preload, views, whenIdle } = environment;
  return new Promise((resolve) => {
    const next = (index: number) => {
      const view = views[index];
      if (!view) {
        resolve();
        return;
      }
      whenIdle(() => {
        void preload(view).then(() => next(index + 1));
      });
    };
    later(() => next(0), idlePreloadDelayMs);
  });
}
