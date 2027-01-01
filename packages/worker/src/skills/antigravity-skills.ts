import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { antigravityHome } from "../harness/native/antigravity.js";
import { writePrivateChatInstructions } from "../harness/private-chat-instructions.js";
import { currentPlatformHost } from "../platform/host/index.js";
import type { ManagedSkillRuntime } from "./skill-materializer.js";

export interface PreparedAntigravityGeminiDir {
  geminiDir: string;
  dispose(): void;
}

function linkEntry(target: string, link: string, isDir: boolean): void {
  currentPlatformHost.createLink(target, link, isDir ? "dir" : "file");
}

/**
 * Prepares a per-turn `--gemini-dir` for Antigravity (`agy acp`) that:
 * 1. Symlinks `antigravity-cli` to the profile's own `<home>/.gemini/antigravity-cli`
 *    so conversations, auth state, DBs and logs stay shared across turns (`session/resume`).
 * 2. Preserves the profile's non-skill `config/*` entries.
 * 3. Writes `config/skills.json` pointing to Foundry's verified read-only skill
 *    snapshot (`<pluginDir>/skills`), which Antigravity natively discovers without
 *    polluting `<workspace>/.agents/skills` or breaking on external symlinks.
 * 4. Holds a private chat's instructions as `GEMINI.md`, agy's user-level file.
 */
export function prepareAntigravityGeminiDir(
  profileId: string,
  managedSkills: ManagedSkillRuntime | undefined,
  turnDir: string,
): PreparedAntigravityGeminiDir {
  const home = antigravityHome(profileId);
  const profileGeminiDir = join(home, ".gemini");
  const profileAppData = join(profileGeminiDir, "antigravity-cli");
  const profileConfig = join(profileGeminiDir, "config");
  mkdirSync(profileAppData, { recursive: true, mode: 0o700 });
  mkdirSync(profileConfig, { recursive: true, mode: 0o700 });

  const geminiDir = join(turnDir, "gemini-dir");
  const configDir = join(geminiDir, "config");
  const appDataLink = join(geminiDir, "antigravity-cli");
  const linkedConfigEntries: string[] = [];

  disposeDir(geminiDir, appDataLink, []);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  linkEntry(profileAppData, appDataLink, true);
  writePrivateChatInstructions(geminiDir, "GEMINI.md", process.env);

  if (existsSync(profileConfig)) {
    for (const entry of readdirSync(profileConfig)) {
      if (entry === "skills" || entry === "skills.json") continue;
      const src = join(profileConfig, entry);
      const dst = join(configDir, entry);
      try {
        const stat = lstatSync(src);
        linkEntry(src, dst, stat.isDirectory());
        linkedConfigEntries.push(dst);
      } catch {
        // Skip disappearing transient entries.
      }
    }
  }

  const entries =
    managedSkills && managedSkills.skills.length > 0
      ? [{ path: join(managedSkills.pluginDir, "skills") }]
      : [];
  writeFileSync(
    join(configDir, "skills.json"),
    JSON.stringify({ entries }, null, 2) + "\n",
    { mode: 0o600 },
  );

  return {
    geminiDir,
    dispose() {
      disposeDir(geminiDir, appDataLink, linkedConfigEntries);
    },
  };
}

function disposeDir(
  geminiDir: string,
  appDataLink: string,
  linkedConfigEntries: string[],
): void {
  for (const link of [appDataLink, ...linkedConfigEntries]) {
    try {
      if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
    } catch {
      // Already absent.
    }
  }
  try {
    rmSync(geminiDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of per-turn wrapper.
  }
}
