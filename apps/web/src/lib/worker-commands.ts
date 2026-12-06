import {
  getPlatformDescriptor,
  type WorkerSetupPlatform,
  type WorkerRelease,
  workerPackageName,
} from "@bd777/foundry-protocol";
import { useEffect, useState } from "react";
import { getWorkerRelease, workerServerURL } from "../api";

/** The command a device already set up runs to check or update itself. */
export const localWorkerCommand = "~/.foundry/bin/foundry-worker";
export const localWorkerCommandWindows =
  '& "$env:USERPROFILE\\.foundry\\bin\\foundry-worker.cmd"';

export type { WorkerSetupPlatform };

export function browserWorkerSetupPlatform(
  platform = globalThis.navigator?.platform ?? "",
): WorkerSetupPlatform {
  if (/^win/i.test(platform)) return "windows";
  if (/^mac/i.test(platform)) return "macos";
  return "linux";
}

export function workerCommandPrompt(platform: WorkerSetupPlatform): string {
  return getPlatformDescriptor(platform).setupShell === "powershell"
    ? "PS>"
    : "$";
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/**
 * The bootstrap for a machine without the local command: pairing a new one,
 * a device set up before the local command existed (worker 0.5.3 and older),
 * or one moving to this server's own worker build. It runs the worker this
 * server names: its own packages through npx, else the npm release.
 */
export function npxWorkerCommand(
  release: WorkerRelease,
  serverURL: string,
  platform?: WorkerSetupPlatform,
): string {
  const windows = getPlatformDescriptor(platform).setupShell === "powershell";
  const npx = windows ? "npx.cmd" : "npx";
  if (release.source !== "server")
    return `${npx} -y ${workerPackageName}@latest`;
  const packages = release.packages.map(({ latestUrl }) => {
    const url = latestUrl.startsWith("/")
      ? `${serverURL}${latestUrl}`
      : latestUrl;
    const flag = `--package=${url}`;
    return windows ? quotePowerShell(flag) : flag;
  });
  return `${npx} -y --prefer-offline ${packages.join(" ")} foundry-worker`;
}

export function workerPairingCommand(
  release: WorkerRelease,
  serverURL: string,
  token: string,
  platform: WorkerSetupPlatform,
  workspacePath?: string,
): string {
  const bootstrap = npxWorkerCommand(release, serverURL, platform);
  if (getPlatformDescriptor(platform).setupShell !== "powershell")
    return `${bootstrap} install --server ${serverURL} --token ${token}`;

  const workspace = workspacePath
    ? ` --workspace ${quotePowerShell(workspacePath)}`
    : "";
  return `${bootstrap} install --server ${quotePowerShell(serverURL)} --token ${quotePowerShell(token)}${workspace}`;
}

/**
 * One-line Windows PowerShell bootstrap that installs Node.js LTS & Git for
 * Windows if missing, fetches this server's worker release, pairs the device,
 * and runs status/doctor.
 */
export function windowsBootstrapCommand(
  serverURL: string,
  token: string,
  workspacePath?: string,
): string {
  const base = serverURL.trim().replace(/\/+$/, "");
  const scriptURL = `${base}/api/worker/install.ps1`;
  const trimmedWorkspace = workspacePath?.trim();
  const workspace = trimmedWorkspace
    ? ` -Workspace ${quotePowerShell(trimmedWorkspace)}`
    : "";
  return `& ([scriptblock]::Create((irm ${quotePowerShell(scriptURL)}))) -Server ${quotePowerShell(base)} -Token ${quotePowerShell(token)}${workspace}`;
}

function escapeBatchEnvValue(value: string): string {
  return value.replace(/[\r\n\0]/g, "").replace(/%/g, "%%");
}

/**
 * Double-clickable Windows `.cmd` launcher generated client-side with the
 * freshly issued one-time pairing token. Passes inputs through environment
 * variables so special characters in paths or tokens never need cmd quoting.
 */
export function windowsBootstrapCmdScript(
  serverURL: string,
  token: string,
  workspacePath?: string,
): string {
  const base = escapeBatchEnvValue(serverURL.trim().replace(/\/+$/, ""));
  const safeToken = escapeBatchEnvValue(token);
  const safeWorkspace = escapeBatchEnvValue(workspacePath?.trim() ?? "");
  const lines = [
    "@echo off",
    "setlocal",
    "chcp 65001 >nul",
    "title Foundry Worker Setup (Windows)",
    `set "FOUNDRY_SETUP_SERVER=${base}"`,
    `set "FOUNDRY_SETUP_TOKEN=${safeToken}"`,
    `set "FOUNDRY_SETUP_WORKSPACE=${safeWorkspace}"`,
    "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $u = $env:FOUNDRY_SETUP_SERVER + '/api/worker/install.ps1'; $sb = [scriptblock]::Create((irm $u)); if ($env:FOUNDRY_SETUP_WORKSPACE) { & $sb -Server $env:FOUNDRY_SETUP_SERVER -Token $env:FOUNDRY_SETUP_TOKEN -Workspace $env:FOUNDRY_SETUP_WORKSPACE } else { & $sb -Server $env:FOUNDRY_SETUP_SERVER -Token $env:FOUNDRY_SETUP_TOKEN }\"",
    "echo.",
    "pause",
    "endlocal",
    "",
  ];
  return lines.join("\r\n");
}

/**
 * The one command that brings a machine to this server's worker without a
 * local command. For a server build it is `install --server`, which updates
 * the worker paired with this server whichever stack holds it and refuses
 * only a machine not yet paired (that needs Add device's token). The npm
 * release's older workers know only `update`.
 */
export function npxUpdateCommand(
  release: WorkerRelease,
  serverURL: string,
): string {
  const bootstrap = npxWorkerCommand(release, serverURL);
  return release.source === "server"
    ? `${bootstrap} install --server ${serverURL}`
    : `${bootstrap} update`;
}

/** How long one read of the release serves every component that asks. */
export const workerReleaseReuseMs = 60_000;

let sharedRelease:
  { promise: Promise<WorkerRelease>; startedAt: number } | undefined;

/**
 * This server's worker release, read once for every component that shows it
 * at about the same time (the server may repack it without a restart, so a
 * later mount reads again). A failed read is not kept.
 */
export function loadWorkerRelease(now = Date.now()): Promise<WorkerRelease> {
  if (sharedRelease && now - sharedRelease.startedAt < workerReleaseReuseMs)
    return sharedRelease.promise;
  const entry = { promise: getWorkerRelease(), startedAt: now };
  sharedRelease = entry;
  entry.promise.catch(() => {
    if (sharedRelease === entry) sharedRelease = undefined;
  });
  return entry.promise;
}

/** Waits before reading a failed release again; the last one repeats. */
export const workerReleaseRetryMs = [2_000, 5_000, 15_000, 30_000, 60_000];

/**
 * This server's worker release; undefined until loaded. A failed read (the
 * server restarting, say) is tried again until it succeeds; `error` says the
 * last one failed.
 */
export function useWorkerRelease(): {
  release?: WorkerRelease;
  bootstrap?: string;
  update?: string;
  error?: string;
} {
  const [release, setRelease] = useState<WorkerRelease>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;
    const read = (attempt: number) => {
      loadWorkerRelease()
        .then((loaded) => {
          if (cancelled) return;
          setRelease(loaded);
          setError(undefined);
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          setError(reason instanceof Error ? reason.message : String(reason));
          const wait =
            workerReleaseRetryMs[
              Math.min(attempt, workerReleaseRetryMs.length - 1)
            ];
          retry = window.setTimeout(() => read(attempt + 1), wait);
        });
    };
    read(0);
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, []);
  return {
    release,
    bootstrap: release
      ? npxWorkerCommand(release, workerServerURL())
      : undefined,
    update: release ? npxUpdateCommand(release, workerServerURL()) : undefined,
    error,
  };
}
