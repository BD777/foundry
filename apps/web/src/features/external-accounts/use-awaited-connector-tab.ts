import type { ConnectorCatalogView } from "@bd777/foundry-protocol";
import { useEffect, useRef } from "react";
import { connectorCatalog, liveStore, useDocumentVisible } from "../../live";

/** A just-installed extension's connector, awaited in the catalog until `until`. */
export interface AwaitedConnector {
  kind: string;
  until: number;
}

/**
 * Opens the awaited connector's tab once the catalog lists it, or gives up
 * when its window ends. A hidden tab reads nothing, so the window does not
 * end there: once the page is shown again after it would have ended, the
 * catalog is read once more (as the reads it missed would have) before it
 * ends.
 */
export function useAwaitedConnectorTab({
  awaited,
  setAwaited,
  catalog,
  load,
  onTabChange,
}: {
  awaited: AwaitedConnector | undefined;
  setAwaited: (awaited: AwaitedConnector | undefined) => void;
  catalog: ConnectorCatalogView["connectors"] | undefined;
  /** Reads the catalog now; settles when the read ends. */
  load: () => Promise<unknown>;
  onTabChange: (kind: string) => void;
}): void {
  const visible = useDocumentVisible();
  const catchingUp = useRef(false);
  useEffect(() => {
    if (!awaited) return;
    if (catalog?.some((entry) => entry.kind === awaited.kind)) {
      onTabChange(awaited.kind);
      setAwaited(undefined);
      return;
    }
    if (!visible) return;
    const wait = awaited.until - Date.now();
    if (wait <= 0) {
      if (catchingUp.current) return;
      catchingUp.current = true;
      const { kind } = awaited;
      void load().finally(() => {
        catchingUp.current = false;
        const shown = liveStore.snapshot(connectorCatalog, undefined).data;
        if (shown?.connectors.some((entry) => entry.kind === kind))
          onTabChange(kind);
        setAwaited(undefined);
      });
      return;
    }
    const timer = setTimeout(() => setAwaited(undefined), wait);
    return () => clearTimeout(timer);
  }, [awaited, catalog, visible]);
}
