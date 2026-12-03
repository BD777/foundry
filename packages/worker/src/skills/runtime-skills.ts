import type { NativeRuntimeId } from "@bd777/foundry-protocol";
import {
  prepareAntigravityGeminiDir,
  type PreparedAntigravityGeminiDir,
} from "./antigravity-skills.js";
import { linkCodexSkills } from "./codex-native-skills.js";
import {
  claudeManagedPrompt,
  codexManagedInput,
  type CodexSkillInput,
} from "./skill-invocation.js";
import type { ManagedSkillRuntime } from "./skill-materializer.js";

export interface RuntimeSkillMountContext {
  workspacePath: string;
  profileId?: string;
  turnDir?: string;
  fallbackSkillsRoot?: string;
}

export interface MountedRuntimeSkills {
  /** Antigravity: per-turn `--gemini-dir` holding `config/skills.json`. */
  geminiDir?: string;
  dispose?(): void;
}

/**
 * Foundry-facing skill contract per native runtime: each runtime decides how
 * to expose Foundry's verified `ManagedSkillRuntime` snapshot natively.
 */
export interface RuntimeSkillAdapter {
  readonly id: NativeRuntimeId;
  mountWorkspaceSkills(
    managed: ManagedSkillRuntime | undefined,
    context: RuntimeSkillMountContext,
  ): MountedRuntimeSkills;
  rewritePrompt(
    prompt: string,
    managed: ManagedSkillRuntime | undefined,
  ): { text: string; codexSkill?: CodexSkillInput };
}

const adapters: Record<NativeRuntimeId, RuntimeSkillAdapter> = {
  claude: {
    id: "claude",
    // Claude Code receives the snapshot directly via SDK pluginDir + skills allowlist.
    mountWorkspaceSkills: () => ({}),
    rewritePrompt: (prompt, managed) => ({
      text: claudeManagedPrompt(prompt, managed),
    }),
  },
  codex: {
    id: "codex",
    mountWorkspaceSkills: (managed, context) => {
      if (managed)
        linkCodexSkills(
          managed,
          context.workspacePath,
          context.fallbackSkillsRoot,
        );
      return {};
    },
    rewritePrompt: (prompt, managed) => {
      const invoked = codexManagedInput(prompt, managed);
      return { text: invoked.text, codexSkill: invoked.skill };
    },
  },
  antigravity: {
    id: "antigravity",
    mountWorkspaceSkills: (managed, context) => {
      if (!context.profileId || !context.turnDir) return {};
      const prepared: PreparedAntigravityGeminiDir =
        prepareAntigravityGeminiDir(
          context.profileId,
          managed,
          context.turnDir,
        );
      return { geminiDir: prepared.geminiDir, dispose: prepared.dispose };
    },
    // Antigravity resolves `/skill-name` natively once loaded via `skills.json`.
    rewritePrompt: (prompt) => ({ text: prompt }),
  },
};

export function getRuntimeSkillAdapter(
  id: NativeRuntimeId,
): RuntimeSkillAdapter {
  return adapters[id];
}
