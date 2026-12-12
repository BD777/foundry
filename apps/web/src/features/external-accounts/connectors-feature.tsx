import type { ToastTone } from "../../components/ui/toast";
import type {
  ConnectorRestricted,
  ConnectorSkillBundle,
  DeviceConnectorDevice,
} from "@bd777/foundry-protocol";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { recheckConnectorAccess } from "../../api";
import {
  connectorCatalog,
  deviceConnectors,
  liveStore,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/loading";
import { PageSurface } from "../../components/ui/page-surface";
import {
  edgeAccessConnectorTab,
  type ConnectorType,
} from "../../lib/connector-types";
import { errorText } from "./account-format";
import { AddConnectorDialog } from "./add-connector-dialog";
import { AppStoreConnectConnector } from "./appstoreconnect-connector";
import { CloudflareConnector } from "./cloudflare-connector";
import { connectorName } from "./connector-text";
import {
  ConnectorPicker,
  RestrictedConnectorDetails,
} from "./connector-picker";
import { CredentialHolding } from "./credential-holding";
import { ConnectorSkills } from "./connector-skills";
import { DeviceHeldConnector } from "./device-held-connector";
import { ConnectorPackagePanel } from "./connector-package-panel";
import { useConnectorPackage } from "./use-connector-package";
import { ExtensionInstallDialog } from "./extension-install-dialog";
import { FeishuConnector } from "./feishu-connector";
import { PageHeader } from "../../components/ui/page-header";
import { ServerHeldConnector } from "./server-held-connector";
import { EdgeAccessSection } from "./edge-access";

/** How often the catalog is read while a just-installed extension's tab is awaited. */
const awaitedCatalogReadMs = 1_500;
const noRestricted: ConnectorRestricted[] = [];
const noBundles: ConnectorSkillBundle[] = [];

export interface ConnectorsFeatureProps {
  currentUserId: string;
  isAdmin: boolean;
  onNotice: (message: string, tone?: ToastTone) => void;
  onTabChange: (tab: ConnectorType) => void;
  tab: ConnectorType;
}

/**
 * The Connectors page: external services a person's sessions use under the
 * person's own identity. A searchable picker chooses among the connectors
 * the catalog lists, public ones Foundry has built in and private ones that
 * connector extensions on the person's devices provide. Under it, where the
 * chosen one keeps its credentials, then its accounts (server-held) or
 * devices (device-held).
 */
export function ConnectorsFeature({
  onTabChange,
  tab,
  ...props
}: ConnectorsFeatureProps) {
  const { t } = useTranslation(["externalAccounts", "common"]);
  const [restrictedSelection, setRestrictedSelection] =
    useState<ConnectorRestricted>();
  const [adding, setAdding] = useState(false);
  // Installing an extension from a repository: the person's devices.
  const [installDevices, setInstallDevices] =
    useState<DeviceConnectorDevice[]>();
  // The connector a just-installed extension provides, shown once listed.
  const [awaited, setAwaited] = useState<{ kind: string; until: number }>();
  const edgeAccess = tab === edgeAccessConnectorTab;

  // The device reports a new extension's connectors at once; read the
  // catalog until its tab is there, then open it.
  const { data: catalogView, error: catalogError } = useLive(
    connectorCatalog,
    undefined,
    { pollMs: awaited ? awaitedCatalogReadMs : undefined },
  );
  const refreshCatalog = useLiveRefresh(connectorCatalog, undefined);
  // A failed read shows as the entry's error.
  const load = () => refreshCatalog().catch(() => undefined);
  const setCatalogView = useLiveMutation(connectorCatalog, undefined);
  const catalog = catalogView?.connectors;
  const restricted = catalogView?.restrictedConnectors ?? noRestricted;
  const skillBundles = catalogView?.skillBundles ?? noBundles;
  const loadError = catalogError ? errorText(catalogError) : "";
  // The last reading of the person's devices, for every device-held
  // connector: the picker's statuses, and what a device-held tab draws
  // first. The tabs read the same live entry.
  const { data: devices } = useLive(deviceConnectors, undefined);
  const refreshDevices = useLiveRefresh(deviceConnectors, undefined);

  useEffect(() => {
    if (!awaited) return;
    if (catalog?.some((entry) => entry.kind === awaited.kind)) {
      onTabChange(awaited.kind);
      setAwaited(undefined);
      return;
    }
    const timer = setTimeout(
      () => setAwaited(undefined),
      Math.max(0, awaited.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [awaited, catalog]);

  // A tab whose connector left (its extension removed) gives way to the first.
  useEffect(() => {
    if (
      catalog?.length &&
      !awaited &&
      !edgeAccess &&
      !catalog.some((entry) => entry.kind === tab)
    )
      onTabChange(catalog[0]!.kind);
  }, [catalog, tab, awaited, edgeAccess]);

  async function installFromRepository() {
    setAdding(false);
    try {
      await refreshDevices();
    } catch (cause) {
      props.onNotice(t("notices.failed", { error: errorText(cause) }), "error");
      return;
    }
    const read = liveStore.snapshot(deviceConnectors, undefined).data;
    if (read) setInstallDevices(read.devices);
  }

  async function recheckRestricted() {
    const next = await recheckConnectorAccess();
    setCatalogView(() => next);
    const kind = restrictedSelection?.connector.kind;
    const stillRestricted = next.restrictedConnectors?.find(
      (item) => item.connector.kind === kind,
    );
    if (stillRestricted) {
      setRestrictedSelection(stillRestricted);
      return;
    }
    setRestrictedSelection(undefined);
    if (kind && next.connectors.some((connector) => connector.kind === kind))
      onTabChange(kind);
  }

  const connector =
    catalog?.find((entry) => entry.kind === tab) ??
    (edgeAccess ? undefined : catalog?.[0]);
  const pkg = useConnectorPackage(catalog, edgeAccess ? "" : tab);
  const instancesRef = useRef<HTMLDivElement>(null);
  return (
    <PageSurface variant="connectors">
      <PageHeader
        title={t("page.title")}
        description={t("page.intro")}
        actions={
          edgeAccess ? undefined : (
            <Button onClick={() => setAdding(true)} size="sm" variant="ghost">
              <Plus aria-hidden="true" size={14} />
              {t("addConnector.open")}
            </Button>
          )
        }
      />
      {loadError && !edgeAccess ? (
        <Alert
          title={t("page.catalogFailed", { error: loadError })}
          tone="error"
        >
          <Button onClick={() => void load()} size="sm">
            {t("common:actions.retry")}
          </Button>
        </Alert>
      ) : !edgeAccess && (!catalog || !connector) ? (
        <Skeleton label={t("page.catalogLoading")} rows={2} variant="rows" />
      ) : (
        <>
          <ConnectorPicker
            catalog={catalog ?? []}
            devices={devices}
            onChange={(kind) => {
              setRestrictedSelection(undefined);
              onTabChange(kind);
            }}
            onEdgeAccessSelect={() => {
              setRestrictedSelection(undefined);
              onTabChange(edgeAccessConnectorTab);
            }}
            onRestrictedSelect={setRestrictedSelection}
            restricted={restricted}
            value={edgeAccess ? edgeAccessConnectorTab : connector!.kind}
          />
          {devices?.devices.flatMap((device) =>
            (device.extensionErrors ?? []).map((error) => (
              <Alert
                key={`${device.deviceId}:${error.extensionId}:${error.kind}`}
                title={t("deviceHeld.extensionDescriptorInvalid", {
                  device: device.name,
                  extension:
                    error.extensionName || error.extensionId || error.kind,
                })}
                tone="error"
              >
                {error.reason}
              </Alert>
            )),
          )}
          {edgeAccess ? (
            <EdgeAccessSection onNotice={props.onNotice} />
          ) : restrictedSelection ? (
            <RestrictedConnectorDetails
              item={restrictedSelection}
              onBack={() => setRestrictedSelection(undefined)}
              onOpenConnector={(kind) => {
                setRestrictedSelection(undefined);
                onTabChange(kind);
              }}
              onRecheck={recheckRestricted}
            />
          ) : (
            <>
              <CredentialHolding
                holding={connector!.holding}
                name={connectorName(connector!)}
                signOutLocal={connector!.signIn?.signOut === false}
              />
              {/* A package's Skills are listed in its panel. */}
              <ConnectorSkills
                bundle={skillBundles.find(
                  (bundle) =>
                    bundle.kind === connector!.kind && bundle.source === "tool",
                )}
              />
              {connector!.package ? (
                <ConnectorPackagePanel
                  onAddInstance={() =>
                    instancesRef.current?.scrollIntoView({
                      behavior: "smooth",
                      block: "start",
                    })
                  }
                  onNotice={props.onNotice}
                  pkg={pkg}
                />
              ) : null}
              {connector!.holding === "device_held" ? (
                <DeviceHeldConnector
                  kind={connector!.kind}
                  key={connector!.kind}
                  onCatalogChanged={() => void load()}
                  onNotice={props.onNotice}
                />
              ) : connector!.kind === "feishu" ? (
                <FeishuConnector
                  {...props}
                  command={connector!.tool.command}
                  deviceName={(id) =>
                    devices?.devices.find((device) => device.deviceId === id)
                      ?.name
                  }
                />
              ) : connector!.kind === "cloudflare" ? (
                <CloudflareConnector
                  currentUserId={props.currentUserId}
                  onNotice={props.onNotice}
                />
              ) : connector!.kind === "appstoreconnect" ? (
                <AppStoreConnectConnector
                  currentUserId={props.currentUserId}
                  onNotice={props.onNotice}
                />
              ) : connector!.extension && connector!.serverHeld ? (
                <div ref={instancesRef}>
                  <ServerHeldConnector
                    connector={connector!}
                    currentUserId={props.currentUserId}
                    onInstancesChanged={pkg.refresh}
                    onNotice={props.onNotice}
                    onPackageChanged={pkg.setView}
                    packageView={pkg.view}
                  />
                </div>
              ) : null}
            </>
          )}
        </>
      )}
      <AddConnectorDialog
        catalog={catalog ?? []}
        onClose={() => setAdding(false)}
        onInstallFromRepository={() => void installFromRepository()}
        open={adding}
      />
      <ExtensionInstallDialog
        devices={installDevices ?? []}
        key={installDevices ? "open" : "closed"}
        onClose={() => setInstallDevices(undefined)}
        onInstalled={(deviceId, reply) => {
          const device = installDevices?.find(
            (entry) => entry.deviceId === deviceId,
          );
          setInstallDevices(undefined);
          props.onNotice(
            t(
              reply.action === "unchanged"
                ? "deviceHeld.extensionUnchanged"
                : reply.action === "updated"
                  ? "deviceHeld.extensionUpdated"
                  : "deviceHeld.extensionInstalled",
              { extension: reply.extension?.name, device: device?.name },
            ),
          );
          const kind = reply.extension?.connectors[0];
          if (kind) setAwaited({ kind, until: Date.now() + 15_000 });
        }}
        target={installDevices ? {} : undefined}
      />
    </PageSurface>
  );
}
