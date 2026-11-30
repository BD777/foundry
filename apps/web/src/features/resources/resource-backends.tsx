import { ToastFeedback } from "../../components/ui/toast";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, KeyRound, Settings } from "lucide-react";
import {
  cuaDriverBackend,
  type ResourceBackend,
  type ResourceBackendInstallResult,
  type ResourceInstance,
} from "@bd777/foundry-protocol";
import { installResourceBackend, refreshDeviceResources } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { FieldHint } from "../../components/ui/field";
import { HelpHint } from "../../components/ui/help-hint";
import { WindowsWindowActions } from "./windows-window-actions";
import { useResourceAction } from "./resource-action";
import { ResourceConfirmDialog } from "./resource-confirm-dialog";
import {
  backendLabel,
  leadingBackendsFirst,
  missingText,
  readinessText,
} from "./resource-groups";
import { LoadingState, Spinner } from "../../components/ui/loading";
import { ButtonRow } from "../../components/ui/button-row";
import { MutedText } from "../../components/ui/text";

const statusClass = "text-xs leading-[1.6] wrap-anywhere";

/** A command's output, captioned, as a bounded block of preformatted text. */
function OutputFigure({
  caption,
  children,
}: {
  caption: string;
  children: string;
}) {
  return (
    <figure className="grid min-w-0 gap-1">
      <figcaption className="text-xs text-ink-muted">{caption}</figcaption>
      <pre className="max-h-60 overflow-auto font-mono text-xs leading-normal wrap-anywhere whitespace-pre-wrap">
        {children}
      </pre>
    </figure>
  );
}

/** Details the cua-driver detector adds about its permission checks. */
export const cuaDriverCheckDetailKeys = new Set([
  "grantRun",
  "grantOutput",
  "permissionCheck",
]);

/** The System Settings pane for each grant cua-driver may be missing. */
const settingsPanes = [
  { code: "tcc_accessibility", pane: "accessibility" },
  { code: "tcc_screen_recording", pane: "screen-recording" },
] as const;

const accessCodes = new Set([
  "cua_driver_not_running",
  "tcc_accessibility",
  "tcc_screen_recording",
]);

/** Each backend of an instance with its readiness in words. */
export function ResourceBackends({
  instance,
  setup,
  disabled = false,
  onChanged,
}: {
  instance: ResourceInstance;
  /** The device's owner may install and grant its backends now. */
  setup: boolean;
  /** The source is reconnecting, so actions stay visible but unavailable. */
  disabled?: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation("resources");
  if (!instance.backends.length) return null;
  // Once one backend serves the resource, the others' gaps are side notes.
  const served = instance.backends.some((backend) => backend.readiness.ready);
  return (
    <ul className="fdy-res-backends grid min-w-0 gap-1.5">
      {leadingBackendsFirst(instance.backends).map((backend) => (
        <li className="grid min-w-0 gap-1.5" key={backend.id}>
          <MutedText
            className="fdy-res-meta leading-normal data-[ready=false]:text-warning-text"
            data-ready={
              backend.readiness.ready ? "true" : served ? "optional" : "false"
            }
          >
            {t("backendLine", {
              backend: backendLabel(backend),
              readiness: readinessText(backend.readiness),
            })}
          </MutedText>
          {setup && backend.id === cuaDriverBackend ? (
            <CuaDriverSetup
              backend={backend}
              windows={instance.platform === "windows"}
              details={instance.details ?? {}}
              device={instance.source}
              disabled={disabled}
              onChanged={onChanged}
            />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * Gets cua-driver going on a Mac, only when the person asks: its official
 * installer, then the macOS grants it needs.
 */
function CuaDriverSetup({
  backend,
  windows,
  details,
  device,
  disabled,
  onChanged,
}: {
  backend: ResourceBackend;
  windows: boolean;
  details: Record<string, string>;
  device: ResourceInstance["source"];
  disabled: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation("resources");
  const action = useResourceAction<
    "install" | "access" | (typeof settingsPanes)[number]["pane"]
  >(false);
  const [installed, setInstalled] = useState<ResourceBackendInstallResult>();
  const [confirming, setConfirming] = useState(false);
  const missing = backend.readiness.missing ?? [];
  const canInstall =
    missing.includes("cua_driver_not_installed") ||
    missing.includes("cua_driver_windows_invalid");
  const windowsAccess =
    windows && !missing.includes("cua_driver_windows_unsupported");
  const canRefresh = windowsAccess && !canInstall;
  const canRequest =
    !canInstall &&
    !missing.includes("cua_driver_awaiting_approval") &&
    missing.some((code) => accessCodes.has(code));
  const panes = canInstall
    ? []
    : settingsPanes.filter(({ code }) => missing.includes(code));
  const check = cuaDriverCheck(details, backend.readiness.ready);
  // "Approve each prompt…" and the like are moot once access is verified.
  const notice =
    backend.readiness.ready || details.grantRun === "verified"
      ? ""
      : action.notice;
  if (
    !canInstall &&
    !canRefresh &&
    !canRequest &&
    !panes.length &&
    !check &&
    !installed &&
    !notice &&
    !action.error
  )
    return null;

  const install = () =>
    void action.run("install", async () => {
      setInstalled(undefined);
      const result = await installResourceBackend(device.id, cuaDriverBackend);
      setInstalled(result);
      onChanged();
      return "";
    });
  const requestAccess = () =>
    void action.run("access", async () => {
      await refreshDeviceResources(device.id, cuaDriverBackend);
      onChanged();
      return windows ? "" : t("access.requested", { device: device.label });
    });

  const openSettings = (pane: (typeof settingsPanes)[number]["pane"]) =>
    void action.run(pane, async () => {
      await refreshDeviceResources(device.id, `${cuaDriverBackend}:${pane}`);
      onChanged();
      return t(`access.panes.${pane}.opened`, { device: device.label });
    });

  return (
    <div className="grid min-w-0 gap-1.5" aria-busy={Boolean(action.running)}>
      {canInstall || canRequest || canRefresh || panes.length ? (
        <ButtonRow>
          {canInstall ? (
            <Button
              aria-busy={action.running === "install"}
              disabled={disabled || Boolean(action.running)}
              size="sm"
              variant="secondary"
              onClick={() => setConfirming(true)}
            >
              {action.running === "install" ? (
                <Spinner />
              ) : (
                <Download aria-hidden="true" size={14} />
              )}
              {action.running === "install"
                ? t("install.installing")
                : t("install.action")}
            </Button>
          ) : null}
          {canRefresh ? (
            <Button
              aria-busy={action.running === "access"}
              disabled={disabled || Boolean(action.running)}
              size="sm"
              variant="secondary"
              onClick={requestAccess}
            >
              {action.running === "access"
                ? t("windows.checking")
                : t("windows.refresh")}
            </Button>
          ) : null}
          {canRequest ? (
            <Button
              aria-busy={action.running === "access"}
              disabled={disabled || Boolean(action.running)}
              size="sm"
              variant="secondary"
              onClick={requestAccess}
            >
              <KeyRound aria-hidden="true" size={14} />
              {action.running === "access"
                ? t("access.requesting", { device: device.label })
                : check?.tone === "error"
                  ? t("access.retryAction")
                  : t("access.action")}
            </Button>
          ) : null}
          {panes.map(({ pane }) => (
            <span className="inline-flex items-center gap-1" key={pane}>
              <Button
                aria-busy={action.running === pane}
                disabled={disabled || Boolean(action.running)}
                size="sm"
                variant="ghost"
                onClick={() => openSettings(pane)}
              >
                <Settings aria-hidden="true" size={14} />
                {action.running === pane
                  ? t("access.opening", { device: device.label })
                  : t(`access.panes.${pane}.action`)}
              </Button>
              <HelpHint label={t(`access.panes.${pane}.helpLabel`)}>
                {t(`access.panes.${pane}.hint`)}
              </HelpHint>
            </span>
          ))}
        </ButtonRow>
      ) : null}
      {disabled ? (
        <FieldHint className={statusClass} role="status">
          {t("reconnectingActionNote")}
        </FieldHint>
      ) : null}
      {check ? (
        check.tone === "error" ? (
          <Alert
            className="fdy-res-install-result"
            details={
              check.output ? (
                <OutputFigure caption={t("access.check.output")}>
                  {check.output}
                </OutputFigure>
              ) : undefined
            }
            title={t(check.key, { device: device.label })}
            tone="error"
          >
            <p>{t("access.check.retry", { device: device.label })}</p>
          </Alert>
        ) : (
          <LoadingState
            className={statusClass}
            label={t(check.key, { device: device.label })}
          />
        )
      ) : null}
      {action.running === "install" ? (
        <LoadingState
          className={statusClass}
          label={t("install.wait", { device: device.label })}
        />
      ) : null}
      {windowsAccess ? (
        <WindowsWindowActions
          canChoose={canRefresh}
          device={device}
          disabled={disabled || Boolean(action.running)}
          onChanged={onChanged}
        />
      ) : null}
      {installed ? <InstallOutcome device={device} result={installed} /> : null}
      {notice ? <Alert size="compact" title={notice} /> : null}
      {action.error ? (
        <ToastFeedback tone="error" title={action.error} />
      ) : null}
      {confirming ? (
        <ResourceConfirmDialog
          confirmLabel={t("install.confirm")}
          description={t(
            windows ? "windows.installDescription" : "install.description",
          )}
          items={[
            t(windows ? "windows.installSource" : "install.items.source", {
              device: device.label,
            }),
            t("install.items.telemetry"),
            t("install.items.license"),
            t(windows ? "windows.approval" : "install.items.grants", {
              device: device.label,
            }),
          ]}
          title={t("install.title", { device: device.label })}
          onClose={() => setConfirming(false)}
          onConfirm={install}
        />
      ) : null}
    </div>
  );
}

type CheckKey =
  | "access.check.waiting"
  | "access.check.live"
  | "access.check.verified"
  | "access.check.failed"
  | "access.check.timedOut";

/**
 * What the last `cua-driver permissions grant` (Request access, or the
 * live recheck) is doing or did, as the detector reported it.
 */
function cuaDriverCheck(
  details: Record<string, string>,
  ready: boolean,
):
  | { key: CheckKey; tone: "status" }
  | { key: CheckKey; tone: "error"; output: string }
  | undefined {
  const live = details.permissionCheck === "live";
  switch (details.grantRun) {
    case "waiting":
      return { key: "access.check.waiting", tone: "status" };
    case "verified":
      return ready
        ? { key: "access.check.verified", tone: "status" }
        : live
          ? { key: "access.check.live", tone: "status" }
          : undefined;
    case "failed":
    case "timed_out":
      return {
        key:
          details.grantRun === "failed"
            ? "access.check.failed"
            : "access.check.timedOut",
        tone: "error",
        output: details.grantOutput ?? "",
      };
    default:
      return live ? { key: "access.check.live", tone: "status" } : undefined;
  }
}

function InstallOutcome({
  device,
  result,
}: {
  device: ResourceInstance["source"];
  result: ResourceBackendInstallResult;
}) {
  const { t } = useTranslation("resources");
  const missing = result.missing ?? [];
  return (
    <Alert
      className="fdy-res-install-result"
      details={
        result.output ? (
          <OutputFigure caption={t("install.output")}>
            {result.output}
          </OutputFigure>
        ) : undefined
      }
      title={t(result.ok ? "install.done" : "install.failed", {
        device: device.label,
      })}
      tone={result.ok ? "success" : "error"}
    >
      {result.error ? <p>{result.error}</p> : null}
      {missing.length ? (
        <p>{t("install.stillMissing", { missing: missingText(missing) })}</p>
      ) : result.ok ? (
        <p>{t("install.nothingMissing")}</p>
      ) : null}
    </Alert>
  );
}
