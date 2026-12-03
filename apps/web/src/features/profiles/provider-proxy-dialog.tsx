import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DeviceProjection } from "@bd777/foundry-protocol";
import { setDeviceProviderProxy } from "../../api/devices";
import { Button } from "../../components/ui/button";
import { ButtonRow } from "../../components/ui/button-row";
import { Dialog } from "../../components/ui/dialog";
import { FieldHint, TextInput } from "../../components/ui/field";
import { FormField, FormLayout } from "../../components/ui/form-field";
import { MutedText } from "../../components/ui/text";
import { ToastFeedback } from "../../components/ui/toast";

function validProviderProxyUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (
      ["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      (url.pathname === "" || url.pathname === "/") &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function ProviderProxyDialog({
  open,
  device,
  providerId,
  providerName,
  currentProxy,
  currentNoProxy,
  onClose,
  onRefresh,
  onDone,
}: {
  open: boolean;
  device: DeviceProjection;
  providerId: string;
  providerName: string;
  currentProxy?: string;
  currentNoProxy?: string;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onDone?: (message: string) => void;
}) {
  const { t } = useTranslation(["profiles", "common"]);
  const [address, setAddress] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const addressRef = useRef<HTMLInputElement>(null);
  const addressId = useId();
  const addressHintId = useId();
  const noProxyId = useId();
  const noProxyHintId = useId();

  const configured = currentProxy?.trim() || "";

  useEffect(() => {
    if (!open) return;
    setAddress(configured);
    setNoProxy(currentNoProxy ?? "");
    setError("");
  }, [open, configured, currentNoProxy]);

  const save = async () => {
    const trimmed = address.trim();
    if (!validProviderProxyUrl(trimmed)) {
      setError(t("providerProxy.addressInvalid"));
      addressRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      await setDeviceProviderProxy(device.id, providerId, {
        url: trimmed,
        ...(noProxy.trim() ? { noProxy: noProxy.trim() } : {}),
      });
      onClose();
      onDone?.(
        t("providerProxy.saved", {
          name: providerName,
          device: device.label,
        }),
      );
      await onRefresh().catch(() => {});
    } catch (cause) {
      setError(
        t("providerProxy.saveFailed", {
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    setError("");
    try {
      await setDeviceProviderProxy(device.id, providerId, { clear: true });
      onClose();
      onDone?.(
        t("providerProxy.cleared", {
          name: providerName,
          device: device.label,
        }),
      );
      await onRefresh().catch(() => {});
    } catch (cause) {
      setError(
        t("providerProxy.saveFailed", {
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={t("providerProxy.title", { name: providerName })}
      description={t("providerProxy.description", { device: device.label })}
      initialFocus={addressRef}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <ButtonRow>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          {configured ? (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void clear()}
            >
              {t("providerProxy.clear")}
            </Button>
          ) : null}
          <Button
            variant="primary"
            busy={busy}
            disabled={busy}
            onClick={() => void save()}
          >
            {t("providerProxy.save")}
          </Button>
        </ButtonRow>
      }
    >
      <FormLayout
        as="form"
        noValidate
        className="gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {configured ? (
          <MutedText>
            {t("providerProxy.current", {
              device: device.label,
              proxy: configured,
            })}
          </MutedText>
        ) : null}
        <FormField htmlFor={addressId}>
          <span>{t("providerProxy.address")}</span>
          <TextInput
            ref={addressRef}
            id={addressId}
            tone="boxed"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("providerProxy.addressPlaceholder")}
            value={address}
            disabled={busy}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={addressHintId}
            onChange={(event) => {
              setAddress(event.target.value);
              if (error) setError("");
            }}
          />
          <FieldHint id={addressHintId} tone={error ? "error" : undefined}>
            {error || t("providerProxy.addressHint", { device: device.label })}
          </FieldHint>
        </FormField>
        <FormField htmlFor={noProxyId}>
          <span>{t("providerProxy.noProxy")}</span>
          <TextInput
            id={noProxyId}
            tone="boxed"
            placeholder={t("providerProxy.noProxyPlaceholder")}
            value={noProxy}
            disabled={busy}
            aria-describedby={noProxyHintId}
            onChange={(event) => setNoProxy(event.target.value)}
          />
          <FieldHint id={noProxyHintId}>
            {t("providerProxy.noProxyHint")}
          </FieldHint>
        </FormField>
      </FormLayout>
    </Dialog>
  );
}

export function ProviderProxyControl({
  device,
  providerId,
  providerName,
  currentProxy,
  currentNoProxy,
  onRefresh,
}: {
  device: DeviceProjection;
  providerId: string;
  providerName: string;
  currentProxy?: string;
  currentNoProxy?: string;
  onRefresh: () => Promise<void>;
}) {
  const { t } = useTranslation("profiles");
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState("");

  if (device.owned === false) return null;
  const online = device.status === "connected";
  const configured = Boolean(currentProxy?.trim());

  return (
    <>
      <Button
        size="sm"
        variant={configured ? "secondary" : "ghost"}
        disabled={!online}
        aria-label={t("providerProxy.buttonLabel", {
          name: providerName,
          device: device.label,
        })}
        onClick={() => {
          setDone("");
          setOpen(true);
        }}
      >
        {t("providerProxy.button")}
      </Button>
      {done ? <ToastFeedback tone="success" title={done} /> : null}
      <ProviderProxyDialog
        open={open}
        device={device}
        providerId={providerId}
        providerName={providerName}
        currentProxy={currentProxy}
        currentNoProxy={currentNoProxy}
        onClose={() => setOpen(false)}
        onRefresh={onRefresh}
        onDone={setDone}
      />
    </>
  );
}
