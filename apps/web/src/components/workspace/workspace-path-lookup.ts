import {
  posixDevicePaths,
  unsupportedWindowsFolder,
  type DevicePathSyntax,
} from "@bd777/foundry-protocol";

/**
 * What to list while a folder path is typed: the directory to read on the
 * device and the partial name to match inside it.
 */
export interface WorkspacePathLookup {
  lookupPath: string;
  parentPath?: string;
  query: string;
}

function trimTrailingSlash(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function parentPathFor(path: string): string | undefined {
  const normalized = trimTrailingSlash(path.trim());
  if (normalized === "/" || normalized === "~") return undefined;
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return undefined;
  return slash === 0 ? "/" : normalized.slice(0, slash);
}

export function workspacePathLookup(
  input: string,
  syntax: DevicePathSyntax = posixDevicePaths,
): WorkspacePathLookup | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  if (syntax.separator === "\\") {
    if (unsupportedWindowsFolder(raw)) return undefined;
    const path = syntax.normalizeFolderForSubmit(raw);
    const parsed = syntax.parse(path);
    if (syntax.isRoot(path)) {
      // Wait for the separator before browsing a share name still being typed.
      if (path.startsWith("\\\\") && !syntax.parse(raw).trailingSeparator)
        return undefined;
      return { lookupPath: path, query: "" };
    }
    const parent = syntax.parent(path);
    const lookupPath = syntax.parse(raw).trailingSeparator
      ? path
      : (parent ?? "~");
    return {
      lookupPath,
      parentPath: syntax.parent(lookupPath),
      query: syntax.parse(raw).trailingSeparator ? "" : parsed.basename,
    };
  }
  if (raw.endsWith("/")) {
    const lookupPath = trimTrailingSlash(raw);
    return { lookupPath, parentPath: parentPathFor(lookupPath), query: "" };
  }
  const slash = raw.lastIndexOf("/");
  // A bare name is looked up in the home folder, never the daemon's cwd.
  if (slash < 0) return { lookupPath: "~", query: raw === "~" ? "" : raw };
  const lookupPath = slash === 0 ? "/" : raw.slice(0, slash);
  return {
    lookupPath,
    parentPath: parentPathFor(lookupPath),
    query: raw.slice(slash + 1),
  };
}

/** Case-insensitive subsequence match, so "prj" finds "projects". */
export function matchesFolderQuery(name: string, query: string): boolean {
  const source = name.toLowerCase();
  let found = 0;
  for (const char of source) {
    if (found < query.length && char === query[found]!.toLowerCase()) found++;
  }
  return found === query.length;
}

/**
 * The folder holding `path`, as typed into the path picker ("/a/b" gives
 * "/a/"), so the picker lists its siblings.
 */
export function parentFolderInput(
  path: string,
  syntax: DevicePathSyntax = posixDevicePaths,
): string {
  if (syntax.separator === "\\") {
    const normalized = syntax.normalizeFolderForSubmit(path);
    const parent = syntax.parent(normalized);
    return parent ? syntax.withTrailingSeparator(parent) : normalized;
  }
  const parent = parentPathFor(path);
  if (!parent) return path.trim();
  return parent.endsWith("/") ? parent : `${parent}/`;
}

/** A folder path as sent to the server: no trailing slash but the root's. */
export function folderPathForSubmit(
  input: string,
  syntax: DevicePathSyntax,
  { preservePosixTrailingSlash = false } = {},
): string | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  if (syntax.separator === "\\")
    return unsupportedWindowsFolder(raw)
      ? undefined
      : syntax.normalizeFolderForSubmit(raw);
  return preservePosixTrailingSlash ? raw : trimTrailingSlash(raw);
}
