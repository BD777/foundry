// The live store: one entry per (resource, key(params)), kept current for
// whoever subscribes to it. All the request discipline of live data lives
// here, the same for every resource:
// - it follows the stream only for event types subscribed resources declare;
// - announcements are gathered per entry (readDelayMs) into one read;
// - one read of an entry at a time; what is announced meanwhile queues
//   exactly one follow-up read;
// - a hidden tab reads nothing (unless the resource says readWhenHidden) and
//   reads once when shown if anything was announced meanwhile;
// - a resync reads every subscribed entry again;
// - polls: while the stream is down (fallback.whileStreamDown, slow),
//   fallback.pollMs while subscribed, visible (or fallback.pollWhenHidden)
//   and fallback.while(data), and fallback.failedPollMs while the last read
//   failed;
// - refresh: an action reads an entry again now and waits for the answer;
// - a read that started before a local write (mutate, an applied event)
//   is discarded and read again, so it never shows older data;
// - a failed read is read again after a pause where the resource says so
//   (retry), and a read that does not answer in time fails (timeoutMs);
// - an entry is dropped releaseMs after its last subscriber leaves; until
//   then a returning subscriber sees its data at once.

import type {
  BrowserEventPayloads,
  BrowserEventType,
} from "@bd777/foundry-protocol";
import type { LiveChange, LiveResource } from "./define";

/** What the store needs of the browser; tests pass fakes. */
export interface LiveEnvironment {
  stream: {
    /**
     * Whether the stream delivers events now; absent: assume it does. A
     * store that starts following while it does not (still connecting, or
     * down before this store followed it) counts it as down until it opens.
     */
    isOpen?(): boolean;
    onStreamEvent<K extends BrowserEventType>(
      type: K,
      handler: (payload: BrowserEventPayloads[K]) => void,
    ): () => void;
    onStreamLifecycle(lifecycle: {
      onError?: () => void;
      onOpen?: () => void;
      onResync?: () => void;
    }): () => void;
  };
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  visibility: {
    visible(): boolean;
    onChange(listener: () => void): () => void;
  };
}

export interface LiveStoreTuning {
  /** Default gathering time of announcements before a read. */
  readDelayMs: number;
  /** Default poll while the stream is down. */
  streamDownPollMs: number;
  /** How long an entry outlives its last subscriber. */
  releaseMs: number;
}

export const liveStoreDefaults: LiveStoreTuning = {
  readDelayMs: 200,
  streamDownPollMs: 20_000,
  releaseMs: 30_000,
};

export interface LiveSnapshot<T> {
  data: T | undefined;
  /** The last read's failure; cleared by the next success or write. */
  error: unknown;
  /** No data yet and none failed: the first read is pending. */
  loading: boolean;
  /** The last read failed and is read again after a pause (retry). */
  retrying: boolean;
  /** Rises with every change of data or error. */
  revision: number;
  /** Reads answered with data so far (local writes do not count). */
  reads: number;
}

/** An entry's state before its first read answers. */
export const loadingSnapshot: LiveSnapshot<never> = Object.freeze({
  data: undefined,
  error: undefined,
  loading: true,
  retrying: false,
  revision: 0,
  reads: 0,
});

// Entries hold resources of any data and params.
type AnyResource = LiveResource<any, any>;

interface Flight {
  controller: AbortController;
  /** entry.writes when the read started. */
  writes: number;
  timeout?: unknown;
}

interface Entry {
  resource: AnyResource;
  params: unknown;
  id: string;
  listeners: Set<() => void>;
  /** Poll intervals subscribers asked for (UseLiveOptions.pollMs). */
  paces: Map<() => void, number>;
  snapshot: LiveSnapshot<unknown>;
  hasData: boolean;
  flight?: Flight;
  /** Something was announced while a read was in flight. */
  followUp: boolean;
  /** Something was announced while the entry could not read. */
  announced: boolean;
  /** Local writes (mutate, applied events) so far. */
  writes: number;
  /**
   * Who waits for the read of a refresh; `hold`: a refresh that reads the
   * entry even while nobody subscribes to it.
   */
  waiters: Array<{
    resolve(): void;
    reject(error: unknown): void;
    hold: boolean;
  }>;
  /** When the last read started. */
  lastReadAt?: number;
  readTimer?: unknown;
  /** When the pending readTimer fires. */
  readDueAt?: number;
  /** Dropped from the store (clear, release): its subscriptions are over. */
  dropped?: boolean;
  pollTimer?: unknown;
  releaseTimer?: unknown;
  retryTimer?: unknown;
  /** Failed reads retried in a row. */
  retries: number;
}

export function createLiveStore(
  environment: LiveEnvironment,
  tuning: Partial<LiveStoreTuning> = {},
) {
  const { readDelayMs, streamDownPollMs, releaseMs } = {
    ...liveStoreDefaults,
    ...tuning,
  };
  const entries = new Map<string, Entry>();
  /** Per event type, the entries following it and the stream subscription. */
  const following = new Map<
    BrowserEventType,
    { entries: Set<Entry>; stop: () => void }
  >();
  /** Since when the stream is down; undefined while it is not. */
  let downSince: number | undefined;
  /** Lifecycle and visibility subscriptions while any entry exists. */
  let stopWatching: (() => void) | undefined;

  const entryId = (resource: AnyResource, params: unknown) =>
    `${resource.name}\u0000${resource.key(params)}`;

  function subscribed(entry: Entry): boolean {
    return entry.listeners.size > 0;
  }

  /** It may read now: subscribed, and the tab shows it (or must anyway). */
  function canRead(entry: Entry): boolean {
    return (
      subscribed(entry) &&
      (entry.resource.readWhenHidden === true ||
        environment.visibility.visible())
    );
  }

  function setSnapshot(entry: Entry, next: LiveSnapshot<unknown>): void {
    entry.snapshot = next;
    for (const listener of [...entry.listeners]) isolated(listener);
  }

  /** A change was announced: read once the burst is over. */
  function announce(entry: Entry, delayMs?: number): void {
    if (!canRead(entry)) {
      entry.announced = true;
      return;
    }
    const delay = delayMs ?? entry.resource.readDelayMs ?? readDelayMs;
    if (entry.readTimer !== undefined) {
      // A pending read stays unless this one is due sooner (a resync).
      if ((entry.readDueAt ?? 0) <= environment.now() + delay) return;
      environment.clearTimer(entry.readTimer);
      entry.readTimer = undefined;
    }
    if (delay <= 0) {
      read(entry);
      return;
    }
    entry.readDueAt = environment.now() + delay;
    entry.readTimer = environment.setTimer(() => {
      entry.readTimer = undefined;
      if (canRead(entry)) read(entry);
      else entry.announced = true;
    }, delay);
  }

  function read(entry: Entry): void {
    if (entry.readTimer !== undefined) {
      environment.clearTimer(entry.readTimer);
      entry.readTimer = undefined;
    }
    if (entry.retryTimer !== undefined) {
      environment.clearTimer(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    entry.announced = false;
    if (entry.flight) {
      entry.followUp = true;
      return;
    }
    const flight: Flight = {
      controller: new AbortController(),
      writes: entry.writes,
    };
    entry.flight = flight;
    entry.lastReadAt = environment.now();
    const { timeoutMs } = entry.resource;
    if (timeoutMs !== undefined)
      flight.timeout = environment.setTimer(() => {
        flight.controller.abort();
        finish(entry, flight, {
          error: new DOMException(
            `No answer within ${timeoutMs} ms`,
            "TimeoutError",
          ),
        });
      }, timeoutMs);
    schedulePoll(entry);
    let answer: Promise<unknown>;
    try {
      answer = entry.resource.read(
        entry.params,
        flight.controller.signal,
        entry.snapshot.data,
      );
    } catch (error) {
      answer = Promise.reject(error);
    }
    answer.then(
      (data) => finish(entry, flight, { data }),
      (error: unknown) => finish(entry, flight, { error }),
    );
  }

  function finish(
    entry: Entry,
    flight: Flight,
    outcome: { data: unknown } | { error: unknown },
  ): void {
    // Dropped or timed out meanwhile: nobody wants its answer.
    if (entry.flight !== flight) return;
    entry.flight = undefined;
    environment.clearTimer(flight.timeout);
    if (flight.writes !== entry.writes) {
      // Older than a local write: its answer may not show it; the read that
      // follows answers the refreshes waiting on this one.
      entry.followUp = true;
    } else if ("data" in outcome) {
      entry.hasData = true;
      entry.retries = 0;
      setSnapshot(entry, {
        data: outcome.data,
        error: undefined,
        loading: false,
        retrying: false,
        revision: entry.snapshot.revision + 1,
        reads: entry.snapshot.reads + 1,
      });
    } else {
      const retrying = scheduleRetry(entry, outcome.error);
      setSnapshot(entry, {
        data: entry.snapshot.data,
        error: outcome.error,
        loading: false,
        retrying,
        revision: entry.snapshot.revision + 1,
        reads: entry.snapshot.reads,
      });
    }
    if (entry.followUp || entry.announced) {
      entry.followUp = false;
      // Whoever waits for a refresh gets the answer of this read, even of
      // an entry only a held refresh reads.
      if (canRead(entry) || entry.waiters.some((waiter) => waiter.hold)) {
        read(entry);
        return;
      }
      entry.announced = true;
    }
    schedulePoll(entry);
    // A retry still to come answers whoever waits.
    if (entry.retryTimer === undefined)
      settle(entry, "error" in outcome ? outcome.error : undefined);
  }

  /** Whether the failure is read again after a pause; schedules that read. */
  function scheduleRetry(entry: Entry, error: unknown): boolean {
    const retry = entry.resource.retry;
    if (
      !retry ||
      entry.retries >= (retry.limit ?? Infinity) ||
      !(retry.when?.(error, entry.snapshot.data) ?? true)
    ) {
      entry.retries = 0;
      return false;
    }
    entry.retries += 1;
    entry.retryTimer = environment.setTimer(() => {
      entry.retryTimer = undefined;
      if (canRead(entry)) read(entry);
      else {
        entry.announced = true;
        settle(entry, entry.snapshot.error);
      }
    }, retry.afterMs);
    return true;
  }

  /** The entry holds its answer: whoever waits for a refresh goes on. */
  function settle(entry: Entry, error?: unknown): void {
    for (const waiter of entry.waiters.splice(0))
      if (error === undefined) waiter.resolve();
      else waiter.reject(error);
  }

  /** Writes data locally (mutate, an applied event); no read. */
  function write(entry: Entry, data: unknown): void {
    entry.writes += 1;
    entry.hasData = true;
    setSnapshot(entry, {
      data,
      error: undefined,
      loading: false,
      retrying: entry.snapshot.retrying,
      revision: entry.snapshot.revision + 1,
      reads: entry.snapshot.reads,
    });
    schedulePoll(entry);
  }

  /** When the entry's next poll is due; undefined: it does not poll now. */
  function pollDue(entry: Entry): number | undefined {
    if (!subscribed(entry)) return undefined;
    const fallback = entry.resource.fallback ?? {};
    // A hidden tab polls nothing, unless the poll follows an operation the
    // person finishes in another tab.
    if (!environment.visibility.visible() && !fallback.pollWhenHidden)
      return undefined;
    const lastReadAt = entry.lastReadAt ?? environment.now();
    const dues: number[] = [];
    const pollMs =
      typeof fallback.pollMs === "function"
        ? fallback.pollMs(entry.snapshot.data, entry.snapshot.error)
        : fallback.pollMs;
    if (pollMs !== undefined && (fallback.while?.(entry.snapshot.data) ?? true))
      dues.push(lastReadAt + pollMs);
    if (
      fallback.failedPollMs !== undefined &&
      entry.snapshot.error !== undefined
    )
      dues.push(lastReadAt + fallback.failedPollMs);
    // A view that speeds up what it shows (an install under way) asks for
    // its own interval, whatever the resource declares.
    if (entry.paces.size > 0)
      dues.push(lastReadAt + Math.min(...entry.paces.values()));
    if (
      downSince !== undefined &&
      environment.visibility.visible() &&
      (fallback.whileStreamDown ?? true)
    )
      dues.push(
        Math.max(lastReadAt, downSince) +
          (fallback.streamDownPollMs ?? streamDownPollMs),
      );
    return dues.length > 0 ? Math.min(...dues) : undefined;
  }

  function schedulePoll(entry: Entry): void {
    if (entry.pollTimer !== undefined) {
      environment.clearTimer(entry.pollTimer);
      entry.pollTimer = undefined;
    }
    // A read in flight schedules the next poll when it ends.
    if (entry.flight) return;
    const due = pollDue(entry);
    if (due === undefined) return;
    const wait = due - environment.now();
    if (wait <= 0) {
      read(entry);
      return;
    }
    entry.pollTimer = environment.setTimer(() => {
      entry.pollTimer = undefined;
      read(entry);
    }, wait);
  }

  /** Subscribed again, shown again: catch up on what was announced. */
  function resume(entry: Entry): void {
    // A read in flight catches up when it ends (finish).
    if (entry.flight) return;
    if (canRead(entry) && (entry.announced || !entry.hasData)) read(entry);
    else schedulePoll(entry);
  }

  function receive(type: BrowserEventType, payload: unknown): void {
    for (const entry of [...(following.get(type)?.entries ?? [])]) {
      isolated(() => {
        const changedBy = entry.resource.changedBy?.[type] as
          | ((
              payload: unknown,
              params: unknown,
              data: unknown,
            ) => LiveChange<unknown, unknown>)
          | undefined;
        const change = changedBy?.(payload, entry.params, entry.snapshot.data);
        if (change === undefined) return;
        if (typeof change === "object" && "readAtMostEveryMs" in change) {
          const wait =
            (entry.lastReadAt ?? Number.NEGATIVE_INFINITY) +
            change.readAtMostEveryMs -
            environment.now();
          announce(entry, Math.max(0, wait));
        } else if (change === "read" || !entry.hasData) announce(entry);
        else write(entry, change.apply(entry.snapshot.data, payload));
      });
    }
  }

  function follow(entry: Entry): void {
    for (const type of entry.resource.eventTypes) {
      let followers = following.get(type);
      if (!followers) {
        followers = {
          entries: new Set(),
          stop: environment.stream.onStreamEvent(type, (payload) =>
            receive(type, payload),
          ),
        };
        following.set(type, followers);
      }
      followers.entries.add(entry);
    }
  }

  function unfollow(entry: Entry): void {
    for (const type of entry.resource.eventTypes) {
      const followers = following.get(type);
      if (!followers) continue;
      followers.entries.delete(entry);
      if (followers.entries.size === 0) {
        following.delete(type);
        followers.stop();
      }
    }
  }

  function watch(): void {
    if (stopWatching) return;
    const stopLifecycle = environment.stream.onStreamLifecycle({
      onError: () => {
        if (downSince !== undefined) return;
        downSince = environment.now();
        entries.forEach(schedulePoll);
      },
      onOpen: () => {
        if (downSince === undefined) return;
        downSince = undefined;
        entries.forEach(schedulePoll);
      },
      onResync: () => entries.forEach((entry) => announce(entry, 0)),
    });
    // Down already (no error to come): poll as while it is down until it
    // opens; a connecting stream opens before that poll is due.
    if (environment.stream.isOpen?.() === false)
      downSince ??= environment.now();
    const stopVisibility = environment.visibility.onChange(() =>
      entries.forEach(resume),
    );
    stopWatching = () => {
      stopLifecycle();
      stopVisibility();
      downSince = undefined;
    };
  }

  function drop(entry: Entry): void {
    environment.clearTimer(entry.readTimer);
    environment.clearTimer(entry.pollTimer);
    environment.clearTimer(entry.retryTimer);
    environment.clearTimer(entry.releaseTimer);
    environment.clearTimer(entry.flight?.timeout);
    entry.flight?.controller.abort();
    entry.flight = undefined;
    settle(entry);
    unfollow(entry);
    entry.dropped = true;
    // A later entry of the same id (after clear) is not this one's to drop.
    if (entries.get(entry.id) === entry) entries.delete(entry.id);
    if (entries.size === 0) {
      stopWatching?.();
      stopWatching = undefined;
    }
  }

  /**
   * Keeps the entry of (resource, params) current while subscribed;
   * `listener` hears each change of its snapshot. `options.pollMs` asks
   * for a read this often (visible tab) while this subscription lasts.
   * Returns the leave.
   */
  function subscribe<T, P>(
    resource: LiveResource<T, P>,
    params: P,
    listener: () => void,
    options: { pollMs?: number } = {},
  ): () => void {
    const id = entryId(resource, params);
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        resource,
        params,
        id,
        listeners: new Set(),
        paces: new Map(),
        snapshot: loadingSnapshot,
        hasData: false,
        followUp: false,
        announced: false,
        writes: 0,
        retries: 0,
        waiters: [],
      };
      entries.set(id, entry);
      watch();
      follow(entry);
    }
    const current = entry;
    let returning = false;
    if (current.releaseTimer !== undefined) {
      environment.clearTimer(current.releaseTimer);
      current.releaseTimer = undefined;
      returning = true;
    }
    // A distinct function per subscription, so one listener may subscribe twice.
    const own = () => listener();
    current.listeners.add(own);
    // Nothing announced what changed while nobody held a resource that
    // neither the stream nor a poll follows: read it again, showing the
    // data held.
    if (
      returning &&
      current.resource.eventTypes.length === 0 &&
      pollDue(current) === undefined
    )
      current.announced = true;
    if (options.pollMs !== undefined) current.paces.set(own, options.pollMs);
    if (current.listeners.size === 1) resume(current);
    else if (options.pollMs !== undefined) schedulePoll(current);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      if (current.dropped) return;
      current.listeners.delete(own);
      // A view's pace that ends while the tab is hidden asked for reads that
      // did not happen: the entry reads once when shown.
      if (
        current.paces.delete(own) &&
        !environment.visibility.visible() &&
        !current.resource.fallback?.pollWhenHidden
      )
        current.announced = true;
      schedulePoll(current);
      if (current.listeners.size > 0) return;
      current.releaseTimer = environment.setTimer(() => {
        current.releaseTimer = undefined;
        if (current.listeners.size === 0) drop(current);
      }, current.resource.releaseMs ?? releaseMs);
    };
  }

  return {
    subscribe,

    /**
     * Reads the entry now, for a person's own action whose result must show
     * at once; one in flight is followed by one more. Settles when the read
     * ends (after its retry, if the resource retries); rejects with its
     * failure. Nothing happens when nobody holds the entry, unless `hold`:
     * then the entry is read and held like a prefetch.
     */
    refresh<T, P>(
      resource: LiveResource<T, P>,
      params: P,
      { hold = false }: { hold?: boolean } = {},
    ): Promise<void> {
      const id = entryId(resource, params);
      const held = entries.get(id);
      if (!held && hold) subscribe(resource, params, () => undefined)();
      const entry = entries.get(id);
      if (!entry || (!subscribed(entry) && !hold)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        entry.waiters.push({ resolve, reject, hold });
        // A read the call itself started (a new entry) answers it.
        if (!(held === undefined && entry.flight)) read(entry);
      });
    },

    /**
     * Drops every entry, held or not: what a new account (or a test that
     * mounts views one after another) must not see of the one before.
     */
    clear(): void {
      for (const entry of [...entries.values()]) drop(entry);
    },

    /** The entry's current snapshot (loadingSnapshot before it exists). */
    snapshot<T, P>(resource: LiveResource<T, P>, params: P): LiveSnapshot<T> {
      return (entries.get(entryId(resource, params))?.snapshot ??
        loadingSnapshot) as LiveSnapshot<T>;
    },

    /**
     * Writes an action's answer into the entry, as an event carrying it
     * would; no read. Nothing happens when nobody holds the entry or `update`
     * answers undefined (there was nothing to change).
     */
    mutate<T, P>(
      resource: LiveResource<T, P>,
      params: P,
      update: (current: T | undefined) => T | undefined,
    ): void {
      const entry = entries.get(entryId(resource, params));
      if (!entry) return;
      const next = update(
        entry.hasData ? (entry.snapshot.data as T) : undefined,
      );
      if (next !== undefined) write(entry, next);
    },

    /**
     * Reads the entry ahead of its view (the person is about to open it);
     * it is held for the resource's release time like a left entry.
     */
    prefetch<T, P>(resource: LiveResource<T, P>, params: P): void {
      subscribe(resource, params, () => undefined)();
    },
  };
}

export type LiveStore = ReturnType<typeof createLiveStore>;

function isolated(run: () => void): void {
  try {
    run();
  } catch (error) {
    console.error("A live resource failed", error);
  }
}
