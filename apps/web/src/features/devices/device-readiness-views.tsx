import type { DeviceProjection } from "@bd777/foundry-protocol";
import { useTranslation } from "react-i18next";
import { Alert } from "../../components/ui/alert";
import {
  DeviceHealthNotices,
  DeviceOfflineNotice,
} from "../../components/devices/device-recovery";
import { DeviceReadinessPanel } from "../../components/devices/runtime-readiness";
import type { DeviceReadiness } from "../../lib/device-readiness";
import { deviceConnection } from "../../lib/device-connection";

/** Offline: since when, why, how to bring it back. Online: hidden rules. */
export function DeviceStatusNotices({
  device,
  readiness,
}: {
  device: DeviceProjection;
  readiness: DeviceReadiness;
}) {
  const { t } = useTranslation("devices");
  const connection = deviceConnection(device);
  if (connection === "reconnecting") {
    return (
      <Alert tone="info" title={t("status.reconnecting")}>
        {t("detail.reconnecting")}
      </Alert>
    );
  }
  if (connection === "offline")
    return <DeviceOfflineNotice device={device} readiness={readiness} />;
  // No runtime can run here yet: what to install, right where the device is.
  const setup =
    device.owned !== false &&
    (readiness.runtimeSummary === "needs_setup" ||
      readiness.runtimeSummary === "installing");
  return (
    <>
      {setup ? (
        <DeviceReadinessPanel
          device={device}
          description={t("readiness.setupIntro")}
          readiness={readiness}
        />
      ) : null}
      <DeviceHealthNotices
        device={device}
        inChecklist={setup}
        readiness={readiness}
      />
    </>
  );
}

/** A newly paired device's readiness, once its first report arrives. */
export function PairedReadiness({
  device,
  readiness,
}: {
  device?: DeviceProjection;
  readiness?: DeviceReadiness;
}) {
  const { t } = useTranslation("devices");
  return device && readiness ? (
    <DeviceReadinessPanel
      device={device}
      description={t("readiness.pairedIntro")}
      readiness={readiness}
    />
  ) : null;
}
