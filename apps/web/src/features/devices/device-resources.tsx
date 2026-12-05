import { ToastFeedback } from "../../components/ui/toast";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ArrowRight, RefreshCw } from "lucide-react";
import {
  cuaDriverBackend,
  macWorkerBackend,
  type DeviceProjection,
  type ResourceInstance,
  type ResourceSourceStatus,
} from "@bd777/foundry-protocol";
import { refreshDeviceResources } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ComputeResourceSettings } from "../../components/resources/compute-resource-settings";
import { ResourceBackends } from "../../components/resources/resource-backends";
import type { ResourceWorkspaceChoice } from "../../components/resources/resource-workspace-policy";
import { DividedList } from "../../components/ui/divided-list";
import { navigateToResources } from "../../lib/in-app-navigation";
import {
  useResourceInventory,
  type ResourceInventory,
} from "../../lib/resource-inventory";
import { HelpHint } from "../../components/ui/help-hint";
import { SectionHeader } from "../../components/ui/page-header";
import { deviceConnection } from "../../lib/device-connection";
import { DeviceSection } from "./device-section";

/**
 * One line on what the resource inventory lists for the device ("5
 * resources · 1 not ready") and the way to the Resources page filtered to it.
 */
function DeviceResourceSummary({
  device,
  inventory: { list, error, loading },
  instances,
  summarySource,
}: {
  device: DeviceProjection;
  inventory: ResourceInventory;
  instances: ResourceInstance[];
  summarySource?: ResourceSourceStatus;
}) {
  const { t } = useTranslation("devices");
  const unready = instances.filter(
    (instance) => instance.state === "unready",
  ).length;
  const stale = instances.filter((instance) => instance.stale).length;
  const summary = list
    ? [
        t("resources.summary.count", { count: instances.length }),
        unready ? t("resources.summary.unready", { count: unready }) : "",
        stale ? t("resources.summary.stale", { count: stale }) : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : t(
        error && !loading
          ? "resources.summary.failed"
          : "resources.summary.loading",
      );
  return (
    <div
      aria-label={t("resources.summary.label", { device: device.label })}
      className="fdy-device-resource-summary flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-line-soft py-2 text-sm text-ink-muted [&>span]:min-w-0 [&>span]:wrap-anywhere"
      role="group"
    >
      <span role="status">{summary}</span>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => navigateToResources(device.id)}
      >
        {t("resources.summary.open")}
        <ArrowRight aria-hidden="true" size={14} />
      </Button>
      {summarySource ? (
        <span className="basis-full">
          {t(
            summarySource.allowRemoteCommands
              ? "resources.summary.remoteOn"
              : "resources.summary.remoteOff",
          )}
        </span>
      ) : null}
    </div>
  );
}

/** Resource inventory and setup for the selected device. */
export function DeviceResources({
  device,
  workspaces,
  onRefresh,
}: {
  device: DeviceProjection;
  workspaces: readonly ResourceWorkspaceChoice[];
  onRefresh: () => Promise<void>;
}) {
  const inventory = useResourceInventory({ device: device.id });
  const instances = (inventory.list?.instances ?? []).filter(
    (instance) => instance.source.id === device.id,
  );
  const source = inventory.list?.sources.find((item) => item.id === device.id);
  const reachable = instances.filter(
    (instance) => instance.state !== "offline" && instance.state !== "gone",
  );
  const screenControl = reachable.find(
    (instance) =>
      instance.state !== "reconnecting" &&
      instance.backends.some(
        (backend) =>
          backend.id === macWorkerBackend && !backend.readiness.ready,
      ),
  );
  const connection = deviceConnection(device);
  const manageable = Boolean(device.owned) && connection === "online";
  const setupDisabled = !manageable || source?.online === false;
  const computerUse = device.owned
    ? reachable.filter((instance) =>
        instance.backends.some((backend) => backend.id === cuaDriverBackend),
      )
    : [];
  const compute =
    device.owned && source
      ? instances.find(
          (instance) =>
            instance.type === "compute" && instance.state !== "gone",
        )
      : undefined;
  const { t } = useTranslation("devices");
  const [busy, setBusy] = useState<"detect" | "access" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const refresh = async (requestAccess?: string) => {
    setBusy(requestAccess ? "access" : "detect");
    setMessage("");
    setError("");
    try {
      const result = await refreshDeviceResources(device.id, requestAccess);
      await onRefresh();
      inventory.reload();
      setMessage(
        !requestAccess
          ? t("resources.detected")
          : result.opened.length
            ? t("resources.settingsOpen", {
                device: device.label,
                panes: result.opened.join(", "),
              })
            : t("resources.promptsShown", { device: device.label }),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("resources.unreachable"),
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <DeviceSection aria-labelledby="fdy-device-resources-heading">
      <SectionHeader
        title={t("resources.title")}
        titleId="fdy-device-resources-heading"
        description={t("resources.intro", { device: device.label })}
        help={
          <HelpHint label={t("resources.introHelpLabel")}>
            {t("resources.introHelp")}
          </HelpHint>
        }
        actions={
          manageable ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => void refresh()}
            >
              <RefreshCw
                className={busy === "detect" ? "animate-spin-slow" : undefined}
                size={14}
              />
              {busy === "detect"
                ? t("resources.detecting")
                : t("resources.detectAgain")}
            </Button>
          ) : null
        }
      />
      <DeviceResourceSummary
        device={device}
        inventory={inventory}
        instances={instances}
        summarySource={compute ? undefined : source}
      />
      {screenControl && !setupDisabled ? (
        <Alert
          tone="warning"
          title={t("resources.screenAccessTitle")}
          actions={
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null}
              onClick={() => void refresh(macWorkerBackend)}
            >
              {busy === "access"
                ? t("resources.asking")
                : t("resources.openSettings")}
            </Button>
          }
        >
          <Trans
            ns="devices"
            i18nKey={
              screenControl.details?.grantTo
                ? "resources.screenAccessGrantTo"
                : "resources.screenAccess"
            }
            values={{
              device: device.label,
              grantTo: screenControl.details?.grantTo,
            }}
            components={{ code: <code /> }}
          />
        </Alert>
      ) : null}
      {computerUse.length || compute ? (
        <DividedList aria-label={t("resources.setupLabel")}>
          {computerUse.map((instance) => (
            <li className="grid min-w-0 gap-2" key={instance.id}>
              <h3 className="text-sm font-semibold text-ink wrap-anywhere">
                {instance.name}
              </h3>
              <ResourceBackends
                instance={instance}
                setup={manageable || connection === "reconnecting"}
                disabled={setupDisabled || instance.state === "reconnecting"}
                onChanged={inventory.reload}
              />
            </li>
          ))}
          {compute ? (
            <li className="grid min-w-0 gap-2" key={compute.id}>
              <h3 className="text-sm font-semibold text-ink wrap-anywhere">
                {compute.name}
              </h3>
              <ComputeResourceSettings
                instance={compute}
                status={source}
                disabled={
                  connection === "reconnecting" ||
                  compute.state === "reconnecting"
                }
                workspaces={workspaces}
                onChanged={inventory.reload}
              />
            </li>
          ) : null}
        </DividedList>
      ) : null}
      {message ? <ToastFeedback tone="success" title={message} /> : null}
      {error ? <ToastFeedback tone="error" title={error} /> : null}
    </DeviceSection>
  );
}
