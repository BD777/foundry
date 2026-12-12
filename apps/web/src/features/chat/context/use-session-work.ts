import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SessionWork,
  WorkControlInput,
  WorkAction,
} from "@bd777/foundry-protocol";
import { controlSessionWork } from "../../../api";
import { sessionWork, useLive, useLiveRefresh } from "../../../live";
import { isSidebarWork, workActions } from "./chat-work-state";

export { workBusyRetryMs } from "../../../live";

/**
 * The work a chat's panel shows, kept current by live/ (sessionWork), and
 * the person's controls on it.
 */
export function useSessionWork(sessionId?: string) {
  const params = { sessionId: sessionId ?? "" };
  const read = useLive(sessionWork, params, { enabled: Boolean(sessionId) });
  const refreshWork = useLiveRefresh(sessionWork, params);
  const [controlError, setControlError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const epoch = useRef(0);
  const retry = useRef<WorkControlInput | undefined>(undefined);
  const list = read.data;
  // A busy database is read once more after a pause: the panel shows that
  // it is retrying, not the failure.
  const error =
    read.error === undefined || read.retrying
      ? undefined
      : read.error instanceof Error
        ? read.error.message
        : String(read.error);
  const refresh = useCallback(async () => {
    // A failure shows as the panel's error.
    if (sessionId) await refreshWork().catch(() => undefined);
  }, [sessionId, refreshWork]);
  useEffect(() => {
    epoch.current++;
    setBusy(undefined);
    setControlError(undefined);
    retry.current = undefined;
  }, [sessionId]);
  const applyControl = useCallback(
    async (input: WorkControlInput) => {
      if (!sessionId || busy) return;
      const version = epoch.current;
      retry.current = input;
      setBusy(input.id || input.action);
      setControlError(undefined);
      try {
        await controlSessionWork(sessionId, input);
        if (version === epoch.current) retry.current = undefined;
        await refresh();
      } catch (e) {
        if (version === epoch.current)
          setControlError(e instanceof Error ? e.message : String(e));
      } finally {
        if (version === epoch.current) setBusy(undefined);
      }
    },
    [sessionId, busy, refresh],
  );
  const control = useCallback(
    async (action: WorkAction, item: SessionWork) => {
      // This UI hides processes and has no conversation-wide stop/barrier action.
      if (!item || !isSidebarWork(item) || !workActions(item).includes(action))
        return;
      const input =
        retry.current?.id === item?.id &&
        retry.current?.action === action &&
        retry.current?.expectedRevision === item?.revision &&
        retry.current?.expectedReferenceRevision === item?.referenceRevision
          ? retry.current
          : {
              id: item?.id,
              action,
              ...(action === "unlink" ? { relatedSessionId: sessionId } : {}),
              expectedRevision: item?.revision,
              expectedReferenceRevision: item?.referenceRevision,
              idempotencyKey: crypto.randomUUID(),
            };
      await applyControl(input);
    },
    [applyControl, sessionId],
  );
  const retryControl = useCallback(async () => {
    // Preserve the exact request: the device may have accepted it before a
    // response was lost, even if polling has since advanced the task revision.
    if (
      retry.current?.id &&
      list?.items.some(
        (item) => item.id === retry.current?.id && isSidebarWork(item),
      )
    )
      await applyControl(retry.current);
  }, [applyControl, list]);
  return {
    sessionId,
    list: sessionId ? list : undefined,
    error: controlError || error,
    controlError,
    controlTargetId: controlError ? retry.current?.id : undefined,
    /** The last read met a busy database; its retry is pending. */
    retrying: read.retrying,
    busy,
    refresh,
    control,
    retryControl,
  };
}
export type SessionWorkController = ReturnType<typeof useSessionWork>;
