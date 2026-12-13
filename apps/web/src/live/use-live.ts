// React's view of the live store: components read live resources here and
// nowhere else.

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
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
  /** The last read failed and is read again after a pause (retry). */
  retrying: boolean;
  /** Reads answered with data so far (a later success raises it). */
  reads: number;
}

const disabledSnapshot: LiveSnapshot<never> = Object.freeze({
  data: undefined,
  error: undefined,
  loading: false,
  retrying: false,
  revision: 0,
  reads: 0,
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
  const value = valueOf(snapshot);
  return keepPrevious ? { ...value, data: value.data ?? held.current } : value;
}

function valueOf<T>(snapshot: LiveSnapshot<T>): LiveValue<T> {
  return {
    data: snapshot.data,
    error: snapshot.error,
    loading: snapshot.loading,
    retrying: snapshot.retrying,
    reads: snapshot.reads,
  };
}

/**
 * useLive for several params of one resource (one entry each, shared with
 * every other reader of them): their values, in the order of `paramsList`.
 */
export function useLiveEach<T, P>(
  resource: LiveResource<T, P>,
  paramsList: readonly P[],
): Array<LiveValue<T>> {
  const keys = paramsList.map((params) => resource.key(params)).join("\u0000");
  const latestParams = useRef(paramsList);
  latestParams.current = paramsList;
  const held = useRef<Array<LiveSnapshot<T>>>([]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const leaves = latestParams.current.map((params) =>
        liveStore.subscribe(resource, params, onChange),
      );
      return () => leaves.forEach((leave) => leave());
    },
    // The keys stand for the params.
    [resource, keys],
  );
  const snapshots = useSyncExternalStore(subscribe, () => {
    const next = latestParams.current.map((params) =>
      liveStore.snapshot(resource, params),
    );
    const previous = held.current;
    if (
      next.length === previous.length &&
      next.every((snapshot, index) => snapshot === previous[index])
    )
      return previous;
    held.current = next;
    return next;
  });
  return useMemo(() => snapshots.map(valueOf), [snapshots]);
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
  const bound = useBoundParams(resource, params);
  return useCallback(
    () => liveStore.refresh(resource, bound),
    [resource, bound],
  );
}

/** Reads a resource ahead of the view that shows it (the person's intent). */
export function prefetchLive<T, P>(
  resource: LiveResource<T, P>,
  params: P,
): void {
  liveStore.prefetch(resource, params);
}

/**
 * Writes an action's answer into the resource's entry for `params`, as the
 * stream event announcing it would; the action does not read again.
 */
export function useLiveMutation<T, P>(
  resource: LiveResource<T, P>,
  params: P,
): (update: (current: T | undefined) => T | undefined) => void {
  const bound = useBoundParams(resource, params);
  return useCallback(
    (update) => liveStore.mutate(resource, bound, update),
    [resource, bound],
  );
}

/**
 * The params of the entry a function acts on, fixed per key: an action that
 * answers after the view moved to other params (another assistant, chat)
 * still writes or reads the entry it was asked for.
 */
function useBoundParams<T, P>(resource: LiveResource<T, P>, params: P): P {
  const key = resource.key(params);
  const bound = useRef<{ key: string; params: P } | undefined>(undefined);
  if (bound.current?.key !== key) bound.current = { key, params };
  return bound.current.params;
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
