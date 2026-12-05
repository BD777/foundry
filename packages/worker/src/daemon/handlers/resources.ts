import {
  cuaDriverBackend,
  daemonMessageTypes,
  macWorkerBackend,
  type ResourceBackendInstallRequest,
  type ResourceBackendInstallResult,
  type ResourceOperateRequest,
  type ResourceOperateResult,
  type ResourceResetRequest,
  type ResourceResetResult,
  type ResourceSourceSettings,
  type WindowsWindowAccessRequest,
  type WindowsWindowAccessResult,
} from "@bd777/foundry-protocol";
import { withManagedTools } from "../../skills/managed-tools.js";
import { windowsEnv, withWindowsEnv } from "../../platform/windows.js";
import {
  createComputeProvider,
  createCuaDriverProvider,
  cuaDriverLeasePrepareRequest,
  cuaDriverScreenControlDetector,
  installResourceBackend,
  isCuaDriverSettingsPane,
  openCuaDriverSettings,
  prepareCuaDriverForLease,
  ProviderRegistry,
  requestCuaDriverAccess,
  requestMacWorkerAccess,
  resourceSettings,
  ResourceOperations,
  ResourceScanner,
} from "../../resources/index.js";
import {
  WindowsWindowAccess,
  resolveWindowsCuaBinary,
} from "../../resources/cua-driver-windows.js";
import { ProviderError } from "../../resources/provider.js";
import { cuaDriverWindowsDetector } from "../../resources/detectors/computer-use-windows-cua-driver.js";
import { foundryTokenEnvName } from "../../session/session-ambient.js";
import { trySendWebSocket } from "../../transport/transport.js";
import type { DaemonContext } from "../context.js";
import { reply, type DaemonDispatch } from "../dispatch.js";
import { errorMessage } from "../../platform/utils.js";

/**
 * The device's resource inventory; it outlives connections, and reports
 * through whichever one is current.
 */
const resourceScanner = new ResourceScanner();
const windowsAccess = new WindowsWindowAccess();
let resourceConnection = new AbortController();

async function windowsWindowAccess(
  payload: WindowsWindowAccessRequest,
  signal: AbortSignal,
): Promise<WindowsWindowAccessResult> {
  signal.throwIfAborted();
  if (payload?.action === "revoke") {
    await windowsAccess.revoke();
  } else {
    if (payload?.action !== "list" && payload?.action !== "request")
      throw new ProviderError(
        "invalid_args",
        "Unknown Windows window access action",
      );
    if (!resolveWindowsCuaBinary())
      throw new ProviderError(
        "cua_driver_not_installed",
        "Install cua-driver on the Windows PC first.",
      );
    if (payload.action === "list") return windowsAccess.list(signal);
    if (typeof payload.choice !== "string")
      throw new ProviderError(
        "invalid_args",
        "Choose a window from the current list",
      );
    await windowsAccess.request(payload.choice, signal);
  }
  await resourceScanner.scanOne(cuaDriverWindowsDetector.id, true);
  return { ok: true };
}

/**
 * Asks the person at this device for access: cua-driver's grant run
 * ("cua-driver"), one of its System Settings panes ("cua-driver:<pane>"),
 * or the worker's own grants. cua-driver's grants are then watched live:
 * each change re-runs only its detector, reported at once. Returns what
 * was opened.
 */
async function requestAccessOnDevice(requested: string): Promise<string[]> {
  if (!requested) return [];
  if (process.platform === "win32" && requested === cuaDriverBackend) {
    await resourceScanner.scanOne(cuaDriverWindowsDetector.id);
    return [];
  }
  const recheckCuaDriver = () =>
    void resourceScanner.scanOne(cuaDriverScreenControlDetector.id);
  if (requested === cuaDriverLeasePrepareRequest) {
    const prepared = await prepareCuaDriverForLease();
    await resourceScanner.scanOne(cuaDriverScreenControlDetector.id);
    return prepared.started ? [cuaDriverBackend] : [];
  }
  if (requested === cuaDriverBackend)
    return requestCuaDriverAccess({
      onDone: recheckCuaDriver,
      onChange: recheckCuaDriver,
    });
  if (requested.startsWith(`${cuaDriverBackend}:`)) {
    const pane = requested.slice(cuaDriverBackend.length + 1);
    if (!isCuaDriverSettingsPane(pane))
      throw new Error(`unknown System Settings pane for cua-driver: ${pane}`);
    return openCuaDriverSettings(pane, { onChange: recheckCuaDriver });
  }
  if (requested === macWorkerBackend) return requestMacWorkerAccess();
  throw new Error(`${requested} needs no access on this device`);
}

/**
 * Folders of the workspaces the current connection serves: compute works in
 * one only when the server names it and this worker serves it.
 */
let servedWorkspacePaths: () => string[] = () => [];
/**
 * Compute (commands a session of this device's owner runs here, only while
 * the owner allows remote commands): in the environment sessions get,
 * without a Foundry token.
 */
const computeProvider = createComputeProvider({
  workspacePaths: () => servedWorkspacePaths(),
  env: () => {
    const { [foundryTokenEnvName]: _token, ...env } = process.env;
    // A copied Windows env keeps its own spelling (usually Path).
    return process.platform === "win32"
      ? withWindowsEnv(env, "PATH", withManagedTools(windowsEnv(env, "PATH")))
      : { ...env, PATH: withManagedTools(env.PATH) };
  },
});
/**
 * Operations on resources sessions lease (resource_operate): the device
 * side of lease fencing and the open provider sessions. Closed whenever the
 * connection is, so a lease never outlives the server's view of it.
 */
const resourceOperations = new ResourceOperations({
  providers: new ProviderRegistry([createCuaDriverProvider(), computeProvider]),
});

/**
 * A registered connection's workspaces are those compute may work in; the
 * server hears the resource inventory now and whenever it changes.
 */
export function serveResources(ctx: DaemonContext): void {
  resourceConnection.abort();
  resourceConnection = new AbortController();
  servedWorkspacePaths = () => ctx.roster.folders();
  resourceScanner.attach({
    send: (report) =>
      trySendWebSocket(ctx.socket, daemonMessageTypes.resourcesReport, report),
    workspacePaths: () => ctx.roster.folders(),
  });
}

/**
 * A closed connection reports nothing and answers nothing. Sessions whose
 * work outlives a short outage (compute's background jobs) stay open for a
 * grace period; the rest close at once.
 */
export function stopServingResources(): void {
  resourceConnection.abort();
  resourceScanner.detach();
  void resourceOperations.suspendAll();
}

/** The device's resources: access, leased operations, settings, backends. */
export function registerResourceHandlers(dispatch: DaemonDispatch): void {
  dispatch
    .on(daemonMessageTypes.refreshResources, (envelope, ctx) => {
      const payload = envelope.payload as
        { requestAccess?: string } | undefined;
      return reply(
        ctx,
        envelope,
        daemonMessageTypes.resourcesRefreshed,
        async () => {
          const opened = await requestAccessOnDevice(
            payload?.requestAccess ?? "",
          );
          // The inventory is detected again too; it reports on its own.
          void resourceScanner.scanAll();
          return { registration: ctx.roster.currentRegistration(), opened };
        },
      );
    })
    .on(daemonMessageTypes.windowsWindowAccess, (envelope, ctx) =>
      reply(
        ctx,
        envelope,
        daemonMessageTypes.windowsWindowAccessResult,
        () =>
          windowsWindowAccess(
            envelope.payload as WindowsWindowAccessRequest,
            resourceConnection.signal,
          ),
        (message, error): WindowsWindowAccessResult => ({
          ok: false,
          error: message,
          errorCode:
            error instanceof ProviderError ? error.code : "target_unavailable",
        }),
      ),
    )
    .on(daemonMessageTypes.resourceOperate, (envelope, ctx) =>
      reply(
        ctx,
        envelope,
        daemonMessageTypes.resourceOperated,
        () =>
          resourceOperations.operate(
            envelope.payload as ResourceOperateRequest,
          ),
        (message): ResourceOperateResult => ({
          results: [],
          error: message,
          errorCode: "backend_error",
        }),
      ),
    )
    .on(daemonMessageTypes.resourceReset, (envelope, ctx) => {
      const payload = envelope.payload as ResourceResetRequest;
      return reply(
        ctx,
        envelope,
        daemonMessageTypes.resourceResetDone,
        () => resourceOperations.reset(payload),
        (message): ResourceResetResult => ({
          resourceId: payload?.resourceId ?? "",
          generation: payload?.generation ?? 0,
          error: message,
        }),
      );
    })
    .on(daemonMessageTypes.resourceSettings, async (envelope, ctx) => {
      const applied = resourceSettings.set(
        envelope.payload as Partial<ResourceSourceSettings> | undefined,
      );
      // Off means off at once, whatever the server does next.
      if (!applied.allowRemoteCommands) await computeProvider.stopAll();
      void resourceScanner.scanAll();
      trySendWebSocket(
        ctx.socket,
        daemonMessageTypes.resourceSettingsApplied,
        applied,
        envelope.id,
      );
    })
    .on(daemonMessageTypes.installResourceBackend, async (envelope, ctx) => {
      const payload = envelope.payload as ResourceBackendInstallRequest;
      let result: ResourceBackendInstallResult;
      try {
        result = await installResourceBackend(payload);
      } catch (error) {
        result = {
          backend: payload?.backend ?? "",
          ok: false,
          error: errorMessage(error),
        };
      }
      // The inventory is detected again; it reports on its own.
      void resourceScanner.scanAll();
      trySendWebSocket(
        ctx.socket,
        daemonMessageTypes.resourceBackendInstalled,
        result,
        envelope.id,
      );
    });
}
