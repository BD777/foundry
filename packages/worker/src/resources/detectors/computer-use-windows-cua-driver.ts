import {
  cuaDriverBackend,
  type ResourceReadiness,
} from "@bd777/foundry-protocol";
import { cuaDriverEnv } from "../cua-driver-host.js";
import {
  approvedWindowsWindow,
  resolveWindowsCuaBinary,
  windowsCuaRelease,
  windowsDesktopProbeTimeoutMs,
} from "../cua-driver-windows.js";
import type { Detector } from "../detector.js";
import { ProviderError } from "../provider.js";

export const cuaDriverWindowsDetector: Detector = {
  id: "computer_use.windows.cua-driver",
  version: 1,
  type: "computer_use",
  platforms: ["win32"],
  intervalMs: 2 * 60_000,
  timeoutMs: windowsDesktopProbeTimeoutMs + 5_000,
  async detect(context) {
    const details: Record<string, string> = {};
    let readiness: ResourceReadiness = { ready: true, level: "permitted" };
    let version: string | undefined;
    const missing = (
      code: string,
      reason: string,
      level: ResourceReadiness["level"] = "installed",
    ): ResourceReadiness => ({ ready: false, level, missing: [code], reason });

    try {
      const binary = resolveWindowsCuaBinary(context.env);
      if (process.arch !== "x64") {
        readiness = missing(
          "cua_driver_windows_unsupported",
          "The pinned Windows driver requires x64.",
        );
      } else if (!binary) {
        readiness = missing(
          "cua_driver_not_installed",
          "The pinned Windows cua-driver is not installed.",
        );
      } else {
        details.path = binary;
        const result = await context.exec(binary, ["--version"], {
          env: cuaDriverEnv(context.env, "win32"),
          timeoutMs: 2_000,
          maxOutputBytes: 4096,
        });
        version = /\d+\.\d+\.\d+[\w.+-]*/.exec(result.stdout)?.[0];
        if (result.code !== 0 || version !== windowsCuaRelease.version) {
          readiness = missing(
            "cua_driver_windows_invalid",
            "The installed driver did not report the pinned version. Reinstall it.",
          );
        } else {
          await approvedWindowsWindow(context.env, context.signal);
        }
      }
    } catch (error) {
      readiness =
        error instanceof ProviderError
          ? missing(
              `cua_driver_windows_${error.code}`,
              error.message,
              "configured",
            )
          : missing(
              "cua_driver_windows_target_unavailable",
              "Could not verify the Windows desktop and window approval.",
              "configured",
            );
    }
    return [
      {
        key: "computer_use/windows/desktop",
        type: "computer_use",
        platform: "windows",
        name: "Windows window control",
        readiness,
        details,
        backends: [
          { id: cuaDriverBackend, mode: "remote_ops", version, readiness },
        ],
      },
    ];
  },
};
