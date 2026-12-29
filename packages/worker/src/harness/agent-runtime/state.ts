import { readdirSync, realpathSync, rmSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  foundryStatePath,
  foundryToolsRoot,
} from "../../platform/state-root.js";
import {
  readJSONFile,
  tryReadJSONFile,
  writePrivateJSONAtomic,
} from "../../platform/storage.js";

export type AgentRuntimeId = "codex" | "claude";
export interface RuntimeDescriptor {
  executable: string;
  version: string;
  sdkEntry?: string;
  sdkVersion?: string;
  generation: string;
}
export interface RuntimeUpdateState {
  state:
    | "checking"
    | "current"
    | "available"
    | "waiting_idle"
    | "updating"
    | "failed"
    | "external";
  checkedAt: string;
  target?: string;
  sdkTarget?: string;
  current?: string;
  detail?: string;
  nextCheckAt?: number;
  failureCount?: number;
  /** Worker-local: a refused version, not tried again until this time. */
  incompatibleTarget?: string;
  incompatibleUntil?: number;
  /**
   * Worker-local: this state belongs to an install the person started, so it
   * is reported even while the runtime is still missing.
   */
  install?: boolean;
}
const descriptorPath = (id: string) =>
  resolve(foundryToolsRoot(), "agent-runtimes", id, "current.json");
export function runtimeDescriptor(id: string): RuntimeDescriptor | undefined {
  return readJSONFile<RuntimeDescriptor>(descriptorPath(id));
}
export function activateRuntime(
  id: string,
  descriptor: RuntimeDescriptor,
): void {
  const previous = runtimeDescriptor(id);
  if (previous)
    writePrivateJSONAtomic(
      resolve(foundryToolsRoot(), "agent-runtimes", id, "previous.json"),
      previous,
    );
  writePrivateJSONAtomic(descriptorPath(id), descriptor);
}
export function runtimeUpdateState(id: string): RuntimeUpdateState | undefined {
  return readJSONFile<RuntimeUpdateState>(
    foundryStatePath("agent-updates", `${id}.json`),
  );
}
export function saveRuntimeUpdate(id: string, state: RuntimeUpdateState): void {
  writePrivateJSONAtomic(
    foundryStatePath("agent-updates", `${id}.json`),
    state,
  );
}

const previousDescriptorPath = (id: string) =>
  resolve(foundryToolsRoot(), "agent-runtimes", id, "previous.json");
/** A managed install folder: "<version>" or "<version>-sdk-<sdk version>". */
const installFolderName = /^\d[0-9A-Za-z.+_-]*$/;

/**
 * The path with symlinks and aliases resolved (macOS /var -> /private/var, a
 * linked home or tools folder, Windows short names and letter case). A missing
 * tail is tolerated: the nearest existing ancestor is resolved and the rest
 * appended, so a descriptor may name a file that has since gone.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parent = dirname(absolute);
    if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === absolute)
      throw error;
    return join(canonicalPath(parent), basename(absolute));
  }
}

/** Folder names compare case-insensitively: two versions never differ only by case. */
const folderKey = (name: string) => name.toLowerCase();

/** The install folder directly under `root` that `path` lies in, if any. */
function installFolderOf(root: string, path: string | undefined) {
  if (!path) return undefined;
  const inside = relative(root, canonicalPath(path));
  const folder = inside.split(sep)[0];
  return folder && folder !== ".." && !isAbsolute(inside)
    ? folderKey(folder)
    : undefined;
}

/**
 * Removes the managed install folders of `id` that neither the current nor the
 * previous descriptor points into (each update installs a folder; nothing else
 * removes them, so a device collects one per release). Descriptors may point into
 * different folders (an SDK-only update reuses the earlier CLI), so retention
 * follows their paths, not folder age. Paths are compared after resolving
 * symlinks and aliases on both sides. Folders that do not look like an install
 * and executables outside the root (an app's or the system's) are never touched.
 *
 * The caller holds the runtime's maintenance gate with no agent work running, so
 * no session or process can still be using a folder the descriptors do not name.
 * Nothing is removed unless the current descriptor's executable or SDK lies in a
 * folder of this root: a current install this function cannot place is one it
 * must not guess about. Returns the folders removed.
 */
export function pruneRuntimeVersions(id: string): string[] {
  const current = runtimeDescriptor(id);
  if (!current) return [];
  const root = canonicalPath(resolve(foundryToolsRoot(), "agent-runtimes", id));
  const previous = tryReadJSONFile<RuntimeDescriptor>(
    previousDescriptorPath(id),
  );
  const folders = (descriptor: RuntimeDescriptor | undefined) =>
    [descriptor?.executable, descriptor?.sdkEntry]
      .map((path) => installFolderOf(root, path))
      .filter((folder) => folder !== undefined);
  const currentFolders = folders(current);
  if (!currentFolders.length) return [];
  const kept = new Set([...currentFolders, ...folders(previous)]);
  const removed: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !installFolderName.test(entry.name) ||
      kept.has(folderKey(entry.name))
    )
      continue;
    rmSync(resolve(root, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}
