import { basename, isAbsolute, resolve } from "node:path";
import {
  getPlatformDescriptor,
  unsupportedWindowsFolder,
  type DevicePathSyntax,
} from "@bd777/foundry-protocol";
import { currentPlatformHost, currentPlatformId } from "./host/index.js";

const localFolderPaths = {
  syntax: getPlatformDescriptor(currentPlatformId).pathSyntax,
  home: () => currentPlatformHost.userHome(),
  resolve,
};

const absoluteFolderMessage = "Enter an absolute folder path on this device.";
const windowsFolderMessage =
  "Enter a folder path with a drive letter or a complete network share.";

export function expandWorkspaceFolderPath(
  path: string,
  host = localFolderPaths,
): string {
  const raw = path.trim();
  if (host.syntax.separator === "\\") {
    if (unsupportedWindowsFolder(raw)) throw new Error(windowsFolderMessage);
    const normalized = host.syntax.normalizeFolderForSubmit(raw);
    if (normalized === "~") return host.home();
    if (normalized.startsWith("~\\")) {
      // Strip repeated separators after the home token before resolving.
      return host.resolve(
        host.home(),
        `.${host.syntax.separator}${normalized.slice(2)}`,
      );
    }
    return normalized;
  }
  if (raw === "~") return host.home();
  if (raw.startsWith("~/")) return host.resolve(host.home(), raw.slice(2));
  return raw;
}

export function resolveBrowserFolderPath(
  path: string,
  host = localFolderPaths,
): string {
  const expanded = expandWorkspaceFolderPath(path, host);
  if (!expanded) return host.home();
  if (host.syntax.separator === "\\" && !host.syntax.isAbsolute(expanded))
    return host.resolve(host.home(), expanded);
  return host.resolve(expanded);
}

export function resolveExistingFolderInput(
  path: string,
  host = localFolderPaths,
  { allowPosixRelative = false } = {},
): string {
  if (host.syntax.separator === "/") {
    if (!allowPosixRelative && !isAbsolute(path))
      throw new Error(absoluteFolderMessage);
    return host.resolve(path);
  }
  const normalized = host.syntax.normalizeFolderForSubmit(path);
  if (!host.syntax.isAbsolute(normalized))
    throw new Error(windowsFolderMessage);
  return host.resolve(normalized);
}

export function workspaceFolderName(
  path: string,
  syntax: DevicePathSyntax = localFolderPaths.syntax,
): string {
  if (syntax.separator === "\\")
    return syntax.basename(path) || syntax.parse(path).root;
  return basename(path);
}
