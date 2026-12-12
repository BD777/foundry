import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DevicePairingStatus } from "@bd777/foundry-protocol";
import { setDevicePairingConsent } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  devicePairingProgress,
  pairingPollMs,
  pairingSettled,
  useLive,
  useLiveMutation,
} from "../../live";
import { joinNames } from "../../lib/device-sharing";
import { serverErrorText } from "../../lib/errors";

export { pairingPollMs, pairingSettled };

/**
 * Where the token stands, read every couple of seconds while the dialog is
 * open until it settles (the live resource owns the polling).
 */
function usePairingStatus(token: string) {
  const params = { token };
  const { data } = useLive(devicePairingProgress, params);
  const write = useLiveMutation(devicePairingProgress, params);
  return {
    status: data?.status,
    update: (next: DevicePairingStatus) => write(() => ({ status: next })),
  };
}

/**
 * What became of the pairing command: when the computer's system account is
 * already used by another person's device, the choice to share it (stated
 * plainly as sharing, never as isolation), then the outcome.
 */
export function PairingProgress({
  token,
  renderPaired,
}: {
  token: string;
  /** What to show under "paired": the new device's readiness. */
  renderPaired?: (deviceId: string) => ReactNode;
}) {
  const { t, i18n } = useTranslation("devices");
  const { status, update } = usePairingStatus(token);
  const [choosing, setChoosing] = useState<"continue" | "cancel">();
  const [acceptedToken, setAcceptedToken] = useState("");
  const [error, setError] = useState("");

  async function choose(accept: boolean): Promise<void> {
    setChoosing(accept ? "continue" : "cancel");
    setError("");
    try {
      const next = await setDevicePairingConsent(token, accept);
      if (accept) setAcceptedToken(token);
      update(next);
    } catch (reason) {
      setError(serverErrorText(reason));
    } finally {
      setChoosing(undefined);
    }
  }

  if (!status) return null;
  if (status.state === "paired")
    return (
      <>
        <Alert tone="success" title={t("add.consent.pairedTitle")}>
          {t("add.consent.paired")}
        </Alert>
        {status.deviceId ? renderPaired?.(status.deviceId) : null}
      </>
    );
  if (status.state === "cancelled")
    return (
      <Alert title={t("add.consent.cancelledTitle")}>
        {t("add.consent.cancelled")}
      </Alert>
    );
  if (status.state === "expired")
    return (
      <Alert title={t("add.consent.expiredTitle")}>
        {t("add.consent.expired")}
      </Alert>
    );
  if (acceptedToken === token)
    return (
      <Alert title={t("add.consent.acceptedTitle")}>
        {t("add.consent.accepted")}
      </Alert>
    );
  if (status.state !== "needs_consent") return null;
  const names = status.sharedWith ?? [];
  return (
    <>
      <Alert
        tone="warning"
        title={t("add.consent.title")}
        actions={
          <>
            <Button
              aria-busy={choosing === "continue"}
              disabled={!!choosing}
              onClick={() => void choose(true)}
              variant="primary"
            >
              {choosing === "continue"
                ? t("add.consent.continuing")
                : t("add.consent.continue")}
            </Button>
            <Button
              aria-busy={choosing === "cancel"}
              disabled={!!choosing}
              onClick={() => void choose(false)}
            >
              {choosing === "cancel"
                ? t("add.consent.cancelling")
                : t("add.consent.cancel")}
            </Button>
          </>
        }
      >
        {t("add.consent.body", {
          names: joinNames(names, i18n.language),
          count: Math.max(names.length, 1),
        })}
      </Alert>
      {error ? (
        <Alert tone="error" title={t("add.consent.failed")}>
          {error}
        </Alert>
      ) : null}
    </>
  );
}
