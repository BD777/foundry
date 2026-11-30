import { delimiter, win32 } from "node:path";

// A Foundry session's own folders (connector links in session-bin, pinned
// tools in .sessions) belong to that session's run only.
const sessionFolder = /\/(session-bin|\.sessions)\/[^/]+\/?$/;

export function splitPathList(
  value: string | undefined,
  platform = process.platform,
): string[] {
  return (value ?? "")
    .split(platform === "win32" ? win32.delimiter : ":")
    .filter(Boolean);
}

export function isSessionPathEntry(
  entry: string,
  platform = process.platform,
): boolean {
  const path =
    platform === "win32"
      ? entry.replace(/^"|"$/g, "").replaceAll("\\", "/").toLowerCase()
      : entry;
  return sessionFolder.test(path);
}

function mergePaths(
  platform: NodeJS.Platform,
  lists: Array<string | undefined>,
): string {
  const seen = new Map<string, string>();
  for (const list of lists)
    for (const entry of splitPathList(list, platform)) {
      const key =
        platform === "win32"
          ? win32
              .normalize(entry.replace(/^"|"$/g, ""))
              .replace(/\\$/, "")
              .toLowerCase()
          : entry;
      if (!seen.has(key)) seen.set(key, entry);
    }
  return [...seen.values()].join(
    platform === "win32" ? win32.delimiter : delimiter,
  );
}

/** Entries in order, the first of each kept, empty ones dropped. */
export function joinPaths(...lists: Array<string | undefined>): string {
  return mergePaths(process.platform, lists);
}

/** A PATH for a long-lived service: no session folders, no repeats. */
export function servicePath(path: string, platform = process.platform): string {
  const entries = splitPathList(path, platform).filter(
    (entry) => !isSessionPathEntry(entry, platform),
  );
  return mergePaths(platform, entries);
}
