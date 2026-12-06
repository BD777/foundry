import type { DeviceSystem } from "./contract.gen.js";
import {
  type DevicePathSyntax,
  posixDevicePaths,
  windowsDevicePaths,
} from "./device-path-syntax.js";

export type WorkerSetupPlatform = "macos" | "linux" | "windows";
export type PlatformId = WorkerSetupPlatform | "unknown";

export interface PlatformDescriptor {
  readonly id: PlatformId;
  readonly pathSyntax: DevicePathSyntax;
  readonly setupShell?: "posix" | "powershell";
}

const platforms: Record<PlatformId, PlatformDescriptor> = {
  macos: { id: "macos", pathSyntax: posixDevicePaths, setupShell: "posix" },
  linux: { id: "linux", pathSyntax: posixDevicePaths, setupShell: "posix" },
  windows: {
    id: "windows",
    pathSyntax: windowsDevicePaths,
    setupShell: "powershell",
  },
  unknown: { id: "unknown", pathSyntax: posixDevicePaths },
};

export function getPlatformDescriptor(id?: string): PlatformDescriptor {
  return id && Object.hasOwn(platforms, id)
    ? platforms[id as PlatformId]
    : platforms.unknown;
}

export function platformFromOsLabel(os?: string): PlatformDescriptor {
  const name = os?.trim() ?? "";
  if (/^(win32|win64|windows\b|windows_nt\b)/i.test(name))
    return platforms.windows;
  if (/^(darwin\b|macos\b|mac os\b|macintel$|macppc$)/i.test(name))
    return platforms.macos;
  if (
    /\b(linux|debian|ubuntu|fedora|centos|alpine|arch|rhel|suse)\b/i.test(name)
  )
    return platforms.linux;
  return platforms.unknown;
}

export function platformForDeviceSystem(
  system?: Partial<Pick<DeviceSystem, "platformId" | "os" | "kernel">>,
): PlatformDescriptor {
  if (system?.platformId !== undefined)
    return getPlatformDescriptor(system.platformId);
  const reported = platformFromOsLabel(system?.os);
  return reported.id === "unknown"
    ? platformFromOsLabel(system?.kernel)
    : reported;
}
