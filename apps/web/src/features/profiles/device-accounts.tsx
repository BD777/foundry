import { accountErrorMessage } from "./account-error-message";
import { ToastFeedback } from "../../components/ui/toast";
import { AgentRuntimeUpdateNotice } from "./agent-runtime-update-notice";
import { AgentRuntimeStatus } from "./agent-runtime-status";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentProfileProjection,
  DeviceProjection,
  ProfileDefinition,
  DeviceProfileBinding,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import {
  inspectDeviceAccount,
  resumeNativeAccount,
  signOutNativeAccount,
} from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Badge } from "../../components/ui/badge";
import { HelpHint } from "../../components/ui/help-hint";
import { MetaLine } from "../../components/ui/meta-line";
import { RowMenu } from "../../components/ui/row-menu";
import { Subheading } from "../../components/ui/subheading";
import { MutedText } from "../../components/ui/text";
import { cn } from "../../lib/cn";
import { runtimeMeta } from "../../components/agent-runtime/runtime-mark";
import { DeviceAccountDefaults } from "./device-account-defaults";
import { SubscriptionProviderSettings } from "./provider-settings";
import { AccountInspection } from "./account-inspection";
import { ProviderProxyDialog } from "./provider-proxy-dialog";
import { ChevronDown, ChevronRight } from "lucide-react";
import { deviceReadiness, runtimeInstallKey } from "../../lib/device-readiness";
import { installRuntime, useRuntimeInstalls } from "../../lib/runtime-installs";
import {
  RuntimeActionButton,
  runtimeReadinessText,
} from "../../components/devices/runtime-readiness";
import { useSharedNow } from "../../lib/use-shared-now";

const accountLogClass =
  "m-0 max-h-60 overflow-auto text-2xs whitespace-pre-wrap";

export type NativeRuntime = AgentProfileProjection["runtime"];

/** The device's official login row for a runtime, when it reported one. */
export function localLoginRow(
  profiles: AgentProfileProjection[],
  deviceId: string,
  runtime: NativeRuntime,
): AgentProfileProjection | undefined {
  return profiles.find(
    (profile) =>
      profile.deviceId === deviceId &&
      profile.origin === "device" &&
      profile.runtime === runtime &&
      profile.connectionType === "local_login",
  );
}

/**
 * One device's official login for one runtime (a subscription), with what
 * its owner does about it here: sign in through the device's own CLI, check
 * the login again, install or update the CLI, resume a suspended account,
 * sign out, and, expanded, the account's usage and the device's defaults.
 */
export function RuntimeAccountRow({
  device,
  runtime,
  account,
  profiles,
  health,
  bindings,
  serverProfiles,
  onRefresh,
  onSignIn,
}: {
  device: DeviceProjection;
  runtime: NativeRuntime;
  account?: AgentProfileProjection;
  /** Profile rows the device reported (any device; this one's are used). */
  profiles: AgentProfileProjection[];
  /** This device's runtime health. */
  health: ProviderHealth[];
  bindings: DeviceProfileBinding[];
  /** Server model providers, to tell which runtimes assigned ones need. */
  serverProfiles: ProfileDefinition[];
  onRefresh: () => Promise<void>;
  onSignIn: () => void;
}) {
  const { t } = useTranslation("profiles");
  const { t: tDevices } = useTranslation("devices");
  const installs = useRuntimeInstalls();
  const readiness = deviceReadiness({
    device,
    providerHealth: health.map((row) => ({
      ...row,
      deviceId: row.deviceId ?? device.id,
    })),
    bindings,
    profiles: serverProfiles,
    installs,
  });
  const ready = readiness.runtimes[runtime];
  const busy = ready.state === "installing" || ready.state === "updating";
  const now = useSharedNow(busy);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [resuming, setResuming] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [proxyOpen, setProxyOpen] = useState(false);
  const [proxyDone, setProxyDone] = useState("");
  const local = account ?? localLoginRow(profiles, device.id, runtime);
  const profileId = runtime === "antigravity" ? local?.id : undefined;
  const proxyProviderId = local?.id ?? `${runtime}_local`;
  const proxyInfo = device.providerProxies?.[proxyProviderId];
  const currentProxy = local?.proxy ?? proxyInfo?.proxy;
  const currentNoProxy = local?.proxyNoProxy ?? proxyInfo?.noProxy;
  const nativeHealth = health.find((row) => row.provider === runtime);
  const status = local?.status ?? nativeHealth?.status;
  const hold = local?.accountHold;
  const signedIn = !!local && status === "healthy";
  const unavailable = status === "unavailable";
  const name = runtimeMeta(runtime).productName;
  const accountName = account ? `${name} · ${account.label}` : name;
  const cli = nativeHealth?.cli;
  const missing = cli?.installed === false;
  const keyring = cli?.keyring;
  const online = device.status === "connected";
  const failed = ready.state === "install_failed";
  const attempt = installs.get(runtimeInstallKey(device.id, runtime));

  async function installCli(): Promise<void> {
    setError("");
    await installRuntime(device.id, runtime);
    await onRefresh().catch(() => {});
  }
  async function checkLogin(): Promise<void> {
    setChecking(true);
    setError("");
    try {
      await inspectDeviceAccount(
        device.id,
        runtime,
        undefined,
        profileId ? { profileId } : undefined,
      );
      await onRefresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("accounts.checkFailed"),
      );
    } finally {
      setChecking(false);
    }
  }
  async function signOut(): Promise<void> {
    setError("");
    try {
      await signOutNativeAccount(device.id, runtime, profileId);
      await onRefresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("accounts.signOutFailed"),
      );
    }
  }

  const summary = hold
    ? t("accounts.suspended")
    : signedIn
      ? local?.accountLabel
        ? t("accounts.signedInAs", { account: local.accountLabel })
        : t("accounts.localLoginDetected")
      : busy || failed || missing
        ? runtimeReadinessText(tDevices, ready, device.label, now)
        : keyring
          ? t(`accounts.keyring.${keyring}`)
          : unavailable
            ? (local?.statusDetail ??
              nativeHealth?.statusDetail ??
              t("accounts.installNative"))
            : t("accounts.noLogin");
  const badge = !online
    ? t("accounts.deviceOffline")
    : hold
      ? t("accounts.suspended")
      : busy
        ? tDevices("readiness.summary.installing")
        : signedIn
          ? t("accounts.localLogin")
          : missing
            ? t("accounts.notInstalled")
            : keyring
              ? t(`accounts.keyringBadge.${keyring}`)
              : unavailable
                ? t("accounts.unavailable")
                : t("accounts.workerNoLogin");

  return (
    <div className="grid gap-0 border-b border-line last:border-b-0">
      <div className="flex min-w-0 items-center gap-3 py-3 max-[700px]:flex-wrap max-[700px]:gap-2">
        <Button
          variant="ghost"
          className="-ml-2 h-auto min-w-0 flex-1 items-center justify-start gap-2.5 rounded-lg border-0 p-2 text-left whitespace-normal active:scale-100 max-[700px]:basis-[70%]"
          aria-expanded={expanded}
          aria-label={t("accounts.detailsLabel", {
            name: accountName,
            device: device.label,
          })}
          onClick={() => setExpanded(!expanded)}
        >
          <span aria-hidden="true" className="flex-none text-ink-faint">
            {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </span>
          <span className="grid min-w-0 flex-1 gap-0.5">
            <strong className="truncate text-sm font-semibold text-ink">
              {account ? `${device.label} · ${account.label}` : device.label}
            </strong>
            <MetaLine
              as="span"
              className="text-xs leading-normal font-normal text-ink-muted"
            >
              {accountErrorMessage(summary)}
              {currentProxy
                ? t("providerProxy.summaryInline", { proxy: currentProxy })
                : null}
            </MetaLine>
          </span>
        </Button>
        <Badge tone={signedIn && online ? "online" : "neutral"}>{badge}</Badge>
        {busy ? null : missing ? (
          <>
            <RuntimeActionButton
              device={device}
              readiness={readiness}
              row={ready}
            />
            {online ? (
              <HelpHint label={t("accounts.installCliHelpLabel", { name })}>
                {t(
                  runtime === "antigravity"
                    ? "accounts.antigravityInstallHint"
                    : "accounts.installCliHint",
                  { device: device.label },
                )}
              </HelpHint>
            ) : null}
          </>
        ) : (
          <>
            {keyring === "missing" ? (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!online}
                  onClick={() => void installCli()}
                >
                  {t("accounts.installKeyring")}
                </Button>
                <HelpHint label={t("accounts.installKeyring")}>
                  {t("accounts.installKeyringHint", { device: device.label })}
                </HelpHint>
              </>
            ) : null}
            {keyring === "locked" ? (
              <HelpHint label={t("accounts.keyringBadge.locked")}>
                {t("accounts.unlockKeyringHint")}
              </HelpHint>
            ) : null}
            {!signedIn && !hold && !unavailable && !keyring ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!online}
                aria-label={t("accounts.signInLabel", {
                  name: accountName,
                  device: device.label,
                })}
                onClick={onSignIn}
              >
                {t("accounts.signIn")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={!online || checking}
              aria-busy={checking}
              aria-label={t("accounts.checkAgainLabel", {
                name: accountName,
                device: device.label,
              })}
              busy={checking}
              onClick={() => void checkLogin()}
            >
              {checking ? t("accounts.checking") : t("accounts.checkAgain")}
            </Button>
          </>
        )}
        <RowMenu
          label={t("accounts.actions", {
            name: accountName,
            device: device.label,
          })}
          disabled={!online}
          items={[
            ...(device.owned !== false
              ? [
                  {
                    key: "proxy",
                    label: currentProxy
                      ? t("providerProxy.menuEdit")
                      : t("providerProxy.menuSet"),
                    onSelect: () => {
                      setProxyDone("");
                      setProxyOpen(true);
                    },
                  },
                ]
              : []),
            ...(signedIn
              ? [
                  {
                    key: "sign-out",
                    label: t("accounts.signOut"),
                    tone: "danger" as const,
                    confirm: {
                      title: t("accounts.signOutTitle", {
                        name: accountName,
                        device: device.label,
                      }),
                      body: t("accounts.signOutBody", {
                        name: accountName,
                        device: device.label,
                      }),
                      action: t("accounts.signOut"),
                    },
                    onSelect: () => void signOut(),
                  },
                ]
              : []),
          ]}
        />
      </div>
      {hold && local ? (
        <Alert
          className="mb-3"
          tone="warning"
          title={t("accounts.suspended")}
          actions={
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={resuming}
                aria-busy={resuming}
                onClick={async () => {
                  setResuming(true);
                  setError("");
                  try {
                    await resumeNativeAccount(device.id, local.id, hold.id);
                    await onRefresh();
                  } catch (cause) {
                    setError(
                      cause instanceof Error
                        ? cause.message
                        : t("accounts.resumeFailed"),
                    );
                  } finally {
                    setResuming(false);
                  }
                }}
              >
                {resuming ? t("accounts.resuming") : t("accounts.resume")}
              </Button>
              <HelpHint label={t("accounts.resumeHelpLabel")}>
                {t("accounts.resumeHint")}
              </HelpHint>
            </>
          }
        >
          {t("accounts.suspendedDetail", {
            account: hold.accountLabel,
            at: new Date(hold.observedAt).toLocaleString(),
          })}
        </Alert>
      ) : null}
      {failed ? (
        <Alert
          className="mb-3"
          tone="error"
          title={t("accounts.installCliFailed", {
            name: accountName,
            device: device.label,
          })}
          actions={
            device.owned !== false && !expanded ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={!online}
                onClick={() => {
                  setProxyDone("");
                  setProxyOpen(true);
                }}
              >
                {t("providerProxy.configureAction")}
              </Button>
            ) : undefined
          }
          details={
            ready.log?.trim() ? (
              <pre className={accountLogClass}>{ready.log}</pre>
            ) : undefined
          }
        >
          {ready.detail}
        </Alert>
      ) : null}
      {cli?.installed && attempt?.state === "failed" ? (
        <Alert
          className="mb-3"
          tone="error"
          title={t("accounts.runtimeChangeFailed", { name })}
          details={
            attempt.log?.trim() ? (
              <pre className={accountLogClass}>{attempt.log}</pre>
            ) : undefined
          }
        >
          {attempt.detail}
        </Alert>
      ) : null}
      {cli?.installed && runtime !== "antigravity" ? (
        <AgentRuntimeUpdateNotice
          cli={cli}
          name={name}
          online={online}
          busy={busy}
          onUpdate={() => void installCli()}
        />
      ) : null}
      {error ? (
        <ToastFeedback tone="error" title={accountErrorMessage(error)} />
      ) : null}
      {proxyDone ? <ToastFeedback tone="success" title={proxyDone} /> : null}
      {device.owned !== false ? (
        <ProviderProxyDialog
          open={proxyOpen}
          device={device}
          providerId={proxyProviderId}
          providerName={accountName}
          currentProxy={currentProxy}
          currentNoProxy={currentNoProxy}
          onClose={() => setProxyOpen(false)}
          onRefresh={onRefresh}
          onDone={setProxyDone}
        />
      ) : null}
      {expanded ? (
        <div
          className={cn(
            "grid gap-6 border-t border-line-soft pt-4 pb-5",
            local && "grid-cols-2 max-[960px]:grid-cols-1",
          )}
        >
          <div className="grid min-w-0 content-start gap-5">
            <AccountInspection
              key={local?.runtimeGeneration ?? cli?.generation ?? runtime}
              profileId={profileId}
              identity={local?.runtimeGeneration ?? cli?.generation}
              deviceId={device.id}
              runtime={runtime}
              online={online}
              onChecked={onRefresh}
            />
            {local && device.owned !== false && !local.baseUrl ? (
              <SubscriptionProviderSettings
                key={`${local.id}:${local.runtimeGeneration ?? ""}`}
                profileId={local.id}
                deviceId={device.id}
                runtime={runtime}
              />
            ) : null}
            {device.owned !== false ? (
              <section className="grid min-w-0 content-start gap-2 border-t border-line-soft pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <Subheading as="h4" size="group">
                    {t("providerProxy.sectionTitle")}
                  </Subheading>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!online}
                    onClick={() => {
                      setProxyDone("");
                      setProxyOpen(true);
                    }}
                  >
                    {t("providerProxy.configureAction")}
                  </Button>
                </div>
                {currentProxy ? (
                  <MetaLine
                    as="p"
                    className="m-0 text-xs leading-normal text-ink-muted"
                  >
                    {t("providerProxy.summaryInline", { proxy: currentProxy })}
                    {currentNoProxy ? `NO_PROXY: ${currentNoProxy}` : null}
                  </MetaLine>
                ) : (
                  <MutedText className="m-0">
                    {t("providerProxy.sectionNone")}
                  </MutedText>
                )}
              </section>
            ) : null}
            {cli?.installed ? (
              <div className="border-t border-line-soft pt-4">
                <AgentRuntimeStatus
                  selfUpdating={runtime === "antigravity"}
                  cli={cli}
                  online={online}
                  busy={busy}
                  onCheck={() => void installCli()}
                />
              </div>
            ) : null}
          </div>
          {local ? (
            <DeviceAccountDefaults
              key={local.id}
              device={device}
              profile={local}
              onRefresh={onRefresh}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
