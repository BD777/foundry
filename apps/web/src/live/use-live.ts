// React's view of the live store: components read live resources here and
// nowhere else.

import { useCallback, useRef, useSyncExternalStore } from "react";
import type { LiveResource } from "./define";
import { browserLiveEnvironment } from "./live-environment";
import { createLiveStore, type LiveSnapshot } from "./live-store";

/** This tab's live store. */
export const liveStore = createLiveStore(browserLiveEnvironment);

export interface UseLiveOptions {
  /** False while the view that shows the data is not shown: no read. */
  enabled?: boolean;
  /**
   * While mounted and enabled, also read the entry this often (while the
   * tab is visible), on top of what the resource declares: for a view that
   * speeds up what it shows, such as an install under way.
   */
  pollMs?: number;
  /**
   * While the entry of new params has no data yet, show the data of the
   * params before it (a view that switches between entries without going
   * blank). Its `loading` stays true until the new data arrives.
   */
  keepPrevious?: boolean;
}

export interface LiveValue<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
}

const disabledSnapshot: LiveSnapshot<never> = Object.freeze({
  data: undefined,
  error: undefined,
  loading: false,
  revision: 0,
});

/**
 * The resource's data for `params`, kept current while the component is
 * mounted and `enabled`. Params with the same key are the same entry, so a
 * new params object each render subscribes once.
 */
export function useLive<T, P>(
  resource: LiveResource<T, P>,
  params: P,
  { enabled = true, pollMs, keepPrevious = false }: UseLiveOptions = {},
): LiveValue<T> {
  const key = resource.key(params);
  const latestParams = useRef(params);
  latestParams.current = params;
  const subscribe = useCallback(
    (onChange: () => void) =>
      enabled
        ? liveStore.subscribe(resource, latestParams.current, onChange, {
            pollMs,
          })
        : () => undefined,
    // The key stands for the params.
    [resource, key, enabled, pollMs],
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    enabled
      ? liveStore.snapshot(resource, latestParams.current)
      : (disabledSnapshot as LiveSnapshot<T>),
  );
  const held = useRef<T | undefined>(undefined);
  if (snapshot.data !== undefined) held.current = snapshot.data;
  return {
    data: keepPrevious ? (snapshot.data ?? held.current) : snapshot.data,
    error: snapshot.error,
    loading: snapshot.loading,
  };
}

/**
 * Reads the resource's entry for `params` now, for a person's own action
 * whose result must show at once. Settles when the read ends and rejects
 * with its failure; does nothing while nobody holds the entry.
 */
export function useLiveRefresh<T, P>(
  resource: LiveResource<T, P>,
  params: P,
): () => Promise<void> {
  const key = resource.key(params);
  const latestParams = useRef(params);
  latestParams.current = params;
  return useCallback(
    () => liveStore.refresh(resource, latestParams.current),
    [resource, key],
  );
}

/**
 * Writes an action's answer into the resource's entry for `params`, as the
 * stream event announcing it would; the action does not read again.
 */
export function useLiveMutation<T, P>(
  resource: LiveResource<T, P>,
  params: P,
): (update: (current: T | undefined) => T | undefined) => void {
  const key = resource.key(params);
  const latestParams = useRef(params);
  latestParams.current = params;
  return useCallback(
    (update) => liveStore.mutate(resource, latestParams.current, update),
    [resource, key],
  );
}

const subscribeVisibility = (onChange: () => void) =>
  browserLiveEnvironment.visibility.onChange(onChange);

/** Whether the page is shown (the visibility the live store follows). */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    browserLiveEnvironment.visibility.visible,
    () => true,
  );
}
