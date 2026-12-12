import { useCallback, useEffect, useRef, useState } from "react";
import { isAbortError } from "../../api";

/** How often a pending read starts again while the page is visible. */
const pendingPollMs = 20_000;

/** Every mounted pending reader, so one write or turn end reaches them all. */
const readers = new Set<(afterWrite: boolean) => void>();

/**
 * Asks every mounted pending read (the shell's counts, the list the page
 * shows) to read again: a chat's turn ended, or the person answered. After a
 * write, a read already on its way is superseded, as it may still carry the
 * old answer.
 */
export function refreshPending(afterWrite = false): void {
  for (const refresh of [...readers]) refresh(afterWrite);
}

interface PendingReaderInput<Value> {
  /** What is read; a different `key` is a different read, started at once. */
  key: string;
  enabled: boolean;
  read: (signal: AbortSignal) => Promise<Value>;
  onValue: (value: Value) => void;
  /** Whether the 20 s tick reads; the tab coming back and requests always do. */
  poll?: () => boolean;
  /** While true nothing reads: another read keeps the same data current. */
  idle?: () => boolean;
}

/**
 * One pending read kept current: when it starts, every 20 s while the tab is
 * visible, when the tab comes back, and when something asks (refreshPending).
 * One read is in flight at a time; requests that arrive meanwhile become one
 * follow-up.
 */
export function usePendingReader<Value>({
  key,
  enabled,
  read,
  onValue,
  poll,
  idle,
}: PendingReaderInput<Value>): {
  /** The last read failed; what it read before is still shown. */
  failed: boolean;
  refresh: (afterWrite?: unknown) => void;
} {
  const [failed, setFailed] = useState(false);
  const latest = useRef({ read, onValue, poll, idle });
  latest.current = { read, onValue, poll, idle };
  const active = useRef(false);
  const request = useRef<{
    controller: AbortController;
    refreshQueued: boolean;
  } | null>(null);

  const refresh = useCallback(function refreshReader(afterWrite?: unknown) {
    if (!active.current || latest.current.idle?.()) return;
    if (request.current) {
      // A slow response still has to reach the page. Coalesce updates
      // that arrive during this read into one subsequent request.
      if (afterWrite !== true) {
        request.current.refreshQueued = true;
        return;
      }
      // A read issued before a successful write may return the old item.
      request.current.controller.abort();
    }
    const current = {
      controller: new AbortController(),
      refreshQueued: false,
    };
    const { signal } = current.controller;
    request.current = current;
    latest.current
      .read(signal)
      .then((value) => {
        if (signal.aborted) return;
        latest.current.onValue(value);
        setFailed(false);
      })
      .catch((reason: unknown) => {
        if (!signal.aborted && !isAbortError(reason)) setFailed(true);
      })
      .finally(() => {
        if (request.current !== current) return;
        request.current = null;
        if (current.refreshQueued) refreshReader();
      });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    active.current = true;
    readers.add(refresh);
    refresh();
    const tick = window.setInterval(() => {
      if (
        document.visibilityState === "visible" &&
        (latest.current.poll?.() ?? true)
      )
        refresh();
    }, pendingPollMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active.current = false;
      readers.delete(refresh);
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      request.current?.controller.abort();
      request.current = null;
    };
  }, [enabled, key, refresh]);

  return { failed, refresh };
}
