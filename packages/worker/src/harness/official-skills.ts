/**
 * The skills each native runtime ships itself, listed with each account's
 * status so the composer can offer them next to the workspace's.
 *
 * Each runtime's adapter (harness/runtimes/) reads them through its own
 * interface without making a model request. The result is kept per program
 * version, since it changes only with the program.
 */
import type { NativeRuntimeId } from "@bd777/foundry-protocol";
import { foundryStatePath } from "../platform/state-root.js";
import { tryReadJSONFile, writeJSON } from "../platform/storage.js";
import { errorMessage } from "../platform/utils.js";
import { nativeCli } from "./native/native-cli.js";
import {
  getHarnessRuntime,
  nativeRuntimeIds,
  type InstalledOfficialSkill,
} from "./runtimes/index.js";

export type { InstalledOfficialSkill } from "./runtimes/index.js";

type OfficialSkillCache = Partial<
  Record<NativeRuntimeId, { version: string; skills: InstalledOfficialSkill[] }>
>;

const cachePath = () => foundryStatePath("official-skills.json");

/**
 * What this process read where the cache cannot be written: a sandboxed
 * session sees no device state and may not write it.
 */
let unsaved: OfficialSkillCache = {};

function readCache(): OfficialSkillCache {
  return {
    ...tryReadJSONFile<OfficialSkillCache>(cachePath()),
    ...unsaved,
  };
}

function programVersion(runtime: NativeRuntimeId): string | undefined {
  const cli = nativeCli(runtime);
  return cli.installed ? (cli.version ?? "unknown") : undefined;
}

/** The runtime's official skills, if read for its installed version. */
export function officialSkills(
  runtime: NativeRuntimeId,
): InstalledOfficialSkill[] | undefined {
  const version = programVersion(runtime);
  const cached = readCache()[runtime];
  return version && cached?.version === version ? cached.skills : undefined;
}

/**
 * Reads the official skills of each installed agent whose version has none
 * recorded yet. Resolves true when anything new was recorded.
 */
export async function refreshOfficialSkills(
  runtimes: readonly NativeRuntimeId[] = nativeRuntimeIds,
): Promise<boolean> {
  const cache = readCache();
  let changed = false;
  for (const runtime of runtimes) {
    const version = programVersion(runtime);
    if (!version || cache[runtime]?.version === version) continue;
    try {
      const skills = await getHarnessRuntime(runtime).readOfficialSkills();
      // Undefined means the runtime cannot be queried yet (e.g. before sign-in):
      // leave uncached so a later refresh populates it once ready.
      if (!skills) continue;
      cache[runtime] = { version, skills };
      changed = true;
    } catch (error) {
      console.error(
        `Reading ${runtime}'s official skills failed: ${errorMessage(error)}`,
      );
    }
  }
  if (changed) {
    try {
      writeJSON(cachePath(), cache);
      unsaved = {};
    } catch {
      unsaved = cache;
    }
  }
  return changed;
}
