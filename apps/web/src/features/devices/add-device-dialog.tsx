import { getPlatformDescriptor } from "@bd777/foundry-protocol";
import { Download } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { createDevicePairingToken, workerServerURL } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { TextInput } from "../../components/ui/field";
import { HelpHint } from "../../components/ui/help-hint";
import { SectionHeader } from "../../components/ui/page-header";
import { SegmentedControl } from "../../components/ui/segmented-control";
import { TerminalBlock } from "../../components/ui/terminal-block";
import { clockTime } from "../../lib/time-format";
import { useCopied } from "../../lib/use-copied";
import {
  browserWorkerSetupPlatform,
  localWorkerCommand,
  localWorkerCommandWindows,
  useWorkerRelease,
  windowsBootstrapCmdScript,
  windowsBootstrapCommand,
  workerCommandPrompt,
  workerPairingCommand,
  type WorkerSetupPlatform,
} from "../../lib/worker-commands";
import { PairingProgress } from "./pairing-progress";

const sectionClass =
  "grid min-w-0 gap-2.5 not-first:mt-5.5 not-first:border-t not-first:border-line not-first:pt-5";

const setupPlatforms = ["macos", "linux", "windows"] as const;

/**
 * Adding a device (a one-time pairing token and the one command that installs
 * the worker this server names, from its own packages or npm; only the
 * token's hash is stored) and checking or repairing one already set up, with
 * the command installed on that machine.
 */
export function AddDeviceDialog({
  onClose,
  renderPaired,
}: {
  onClose: () => void;
  /** The paired device's readiness, shown once pairing completes. */
  renderPaired?: (deviceId: string) => ReactNode;
}) {
  const [pairing, setPairing] = useState<{
    token: string;
    expiresAt: string;
  }>();
  const { t } = useTranslation(["devices", "common"]);
  const [platform, setPlatform] = useState(browserWorkerSetupPlatform);
  const [workspacePath, setWorkspacePath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { copied, copy, reset: resetCopied } = useCopied();
  const worker = useWorkerRelease();
  const windows = getPlatformDescriptor(platform).setupShell === "powershell";
  const prompt = workerCommandPrompt(platform);
  const switchCommand = windows ? undefined : worker.update;

  const command =
    pairing && worker.release
      ? windows
        ? windowsBootstrapCommand(
            workerServerURL(),
            pairing.token,
            workspacePath,
          )
        : workerPairingCommand(
            worker.release,
            workerServerURL(),
            pairing.token,
            platform,
            workspacePath,
          )
      : "";

  function downloadWindowsInstaller(): void {
    if (!pairing) return;
    const script = windowsBootstrapCmdScript(
      workerServerURL(),
      pairing.token,
      workspacePath,
    );
    const blob = new Blob([script], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "foundry-setup-windows.cmd";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function issue(): Promise<void> {
    setBusy(true);
    setError("");
    resetCopied();
    try {
      setPairing(await createDevicePairingToken());
    } catch (reason) {
      setError(
        reason instanceof Error && reason.message
          ? reason.message
          : t("common:errors.serverUnreachable"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t("add.dialogTitle")}
      description={t("add.dialogIntro")}
      busy={busy}
      onClose={onClose}
    >
      <section className={sectionClass}>
        <div className="grid justify-items-start gap-1.5">
          <span className="text-xs font-medium text-ink">
            {t("add.platform.label")}
          </span>
          <SegmentedControl<WorkerSetupPlatform>
            aria-label={t("add.platform.label")}
            onValueChange={setPlatform}
            options={setupPlatforms.map((value) => ({
              value,
              label: t(`add.platform.${value}`),
            }))}
            value={platform}
            wrap
          />
        </div>
        {windows ? <WindowsPrerequisites /> : null}
        <SectionHeader
          level={3}
          title={t("add.title")}
          description={t(windows ? "add.windows.intro" : "add.intro")}
          help={
            windows ? undefined : (
              <HelpHint label={t("add.mirrorHelpLabel")}>
                <Trans
                  ns="devices"
                  i18nKey="add.mirrorNote"
                  values={{ flag: "--registry https://registry.npmjs.org/" }}
                  components={{ code: <code /> }}
                />
              </HelpHint>
            )
          }
        />
        {pairing && command ? (
          <>
            {windows ? (
              <label className="grid gap-1.5 text-xs font-medium text-ink">
                {t("add.windows.workspacePath")}
                <TextInput
                  autoComplete="off"
                  onChange={(event) => setWorkspacePath(event.target.value)}
                  placeholder={t("add.windows.workspaceExample")}
                  spellCheck={false}
                  tone="boxed"
                  value={workspacePath}
                />
              </label>
            ) : null}
            <TerminalBlock lines={[{ id: "setup", prompt, value: command }]} />
            <Alert
              size="compact"
              title={t("add.tokenExpiry", {
                time: clockTime(pairing.expiresAt) || pairing.expiresAt,
              })}
            >
              {windows ? (
                t("add.windows.tokenWorkspace")
              ) : (
                <Trans
                  ns="devices"
                  i18nKey="add.tokenWorkspace"
                  values={{ flag: "--workspace <path>" }}
                  components={{ code: <code /> }}
                />
              )}
            </Alert>
            <div className="flex flex-wrap gap-2">
              {windows ? (
                <Button onClick={downloadWindowsInstaller} variant="primary">
                  <Download aria-hidden="true" className="size-3.5" />
                  {t("add.windows.downloadInstaller")}
                </Button>
              ) : null}
              <Button onClick={() => void copy(command, command)}>
                {copied(command)
                  ? t("common:actions.copied")
                  : t(
                      windows
                        ? "add.windows.copyPowerShell"
                        : "add.copyCommand",
                    )}
              </Button>
              <Button
                disabled={busy}
                onClick={() => void issue()}
                variant="ghost"
              >
                {t("add.newToken")}
              </Button>
            </div>
            <PairingProgress
              renderPaired={renderPaired}
              token={pairing.token}
            />
          </>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() => void issue()}
              variant="primary"
            >
              {busy ? t("add.creating") : t("add.create")}
            </Button>
          </div>
        )}
        {error || worker.error ? (
          <Alert tone="error" title={t("add.failedTitle")}>
            {error || worker.error}
          </Alert>
        ) : null}
      </section>
      <section className={sectionClass}>
        <SectionHeader
          level={3}
          title={t(windows ? "add.windows.checkTitle" : "add.repairTitle")}
          description={t(
            windows ? "add.windows.checkIntro" : "add.repairIntro",
          )}
        />
        <TerminalBlock
          lines={(windows
            ? ["status", "doctor", "update"]
            : ["doctor", "update"]
          ).map((action) => ({
            id: action,
            prompt,
            value: `${windows ? localWorkerCommandWindows : localWorkerCommand} ${action}`,
          }))}
        />
        {worker.release?.source === "server" && switchCommand ? (
          <>
            <Alert
              size="compact"
              title={t("add.repairServerBuildTitle", {
                version: worker.release.version,
              })}
            >
              {t("add.repairServerBuild")}
            </Alert>
            <TerminalBlock
              lines={[
                {
                  id: "switch",
                  prompt,
                  value: switchCommand,
                },
              ]}
            />
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void copy(switchCommand, "switch")}>
                {copied("switch")
                  ? t("common:actions.copied")
                  : t("add.copyCommand")}
              </Button>
            </div>
          </>
        ) : switchCommand ? (
          <Alert
            size="compact"
            title={
              <Trans
                ns="devices"
                i18nKey="add.repairLegacy"
                values={{ update: switchCommand }}
                components={{ code: <code /> }}
              />
            }
          />
        ) : null}
      </section>
      {windows ? (
        <section className={sectionClass}>
          <SectionHeader
            level={3}
            title={t("add.windows.resourcesTitle")}
            description={t("add.windows.browser")}
          />
          <p className="text-xs leading-relaxed text-ink-muted">
            {t("add.windows.computerUse")}
          </p>
        </section>
      ) : null}
    </Dialog>
  );
}

function WindowsPrerequisites() {
  const { t } = useTranslation("devices");
  const command = (
    <code className="inline-block font-mono whitespace-nowrap text-ink" />
  );
  const filePath = <code className="font-mono break-all text-ink" />;
  return (
    <div className="mb-2 grid gap-2">
      <SectionHeader
        level={3}
        title={t("add.windows.prerequisitesTitle")}
        description={t("add.windows.prerequisitesIntro")}
      />
      <ul className="m-0 grid list-disc gap-1.5 pl-4 text-xs leading-relaxed text-ink-muted">
        <li>
          <Trans
            t={t}
            i18nKey="add.windows.checkNode"
            components={{ command }}
          />
        </li>
        <li>
          <Trans
            t={t}
            i18nKey="add.windows.checkGit"
            components={{ command }}
          />
        </li>
        <li>
          <Trans t={t} i18nKey="add.windows.claude" components={{ command }} />
        </li>
        <li>
          <Trans t={t} i18nKey="add.windows.codex" components={{ command }} />
          <p className="mt-1">
            <Trans
              t={t}
              i18nKey="add.windows.codexAuth"
              components={{
                command,
                filePath,
                docs: (
                  <a
                    className="text-ink underline underline-offset-2"
                    href="https://developers.openai.com/codex/config-reference"
                    rel="noreferrer"
                    target="_blank"
                  />
                ),
              }}
            />
          </p>
        </li>
      </ul>
    </div>
  );
}
