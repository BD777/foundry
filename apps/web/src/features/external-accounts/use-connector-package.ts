import type {
  ConnectorDescriptor,
  ConnectorPackageView,
} from "@bd777/foundry-protocol";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  connectorPackagePanel,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { errorText } from "./account-format";

/**
 * The package panel of the open connector: a detail of its catalog entry.
 * Connectors without a package declaration do not ask the package API.
 */
export function useConnectorPackage(
  catalog: ConnectorDescriptor[] | undefined,
  kind: string,
) {
  const { t } = useTranslation("externalAccounts");
  const packaged = Boolean(
    catalog?.find((entry) => entry.kind === kind)?.package,
  );
  const params = { kind };
  const panel = useLive(connectorPackagePanel, params, { enabled: packaged });
  const write = useLiveMutation(connectorPackagePanel, params);
  const [retrying, setRetrying] = useState(false);

  const setView = useCallback(
    (view: ConnectorPackageView) => write((current) => ({ ...current, view })),
    [write],
  );
  const refreshPanel = useLiveRefresh(connectorPackagePanel, params);
  // A failed read shows as the entry's error.
  const refresh = useCallback(
    () => refreshPanel().catch(() => undefined),
    [refreshPanel],
  );
  /** Re-reads the package without the loading state, after its instances changed. */
  const reread = useCallback(() => void refresh(), [refresh]);
  // A read after a save that failed is told as a notice (the panel keeps
  // the saved selection), not as the panel's failure.
  const [noticed, setNoticed] = useState<unknown>();
  /**
   * The panel saved a new selection: show it, then read its repository.
   * Rejects with that read's failure.
   */
  const saved = useCallback(
    (view: ConnectorPackageView) => {
      setView(view);
      return refreshPanel().catch((cause: unknown) => {
        setNoticed(cause);
        throw cause;
      });
    },
    [setView, refreshPanel],
  );
  const retry = useCallback(() => {
    setRetrying(true);
    // A write clears the failure the retry shows over.
    write((current) => current ?? {});
    void refresh().finally(() => setRetrying(false));
  }, [write, refresh]);

  const unlisted = packaged && panel.data && !panel.data.view;
  return {
    refresh: reread,
    view: packaged ? panel.data?.view : undefined,
    setView,
    saved,
    repository: packaged ? panel.data?.repository : undefined,
    loading: packaged && (panel.loading || retrying),
    error: !packaged
      ? ""
      : panel.error && panel.error !== noticed
        ? errorText(panel.error)
        : unlisted
          ? t("connectorPackage.notListed")
          : "",
    retry,
  };
}
