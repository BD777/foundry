import type {
  AgentModelOption,
  NativeRuntimeId,
  OfficialSkill,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import type { AgentProfileLocalConfig } from "../profiles.js";

export interface InstalledOfficialSkill extends OfficialSkill {
  /** Codex: its SKILL.md, offered to the session by path. */
  path?: string;
}

/**
 * Foundry-facing contract for each native runtime's harness operations
 * (CLI detection, local readiness, official bundled skills discovery, and
 * native login model catalog).
 */
export interface HarnessRuntimeAdapter {
  readonly id: NativeRuntimeId;
  readonly displayName: string;
  cli(): ProviderHealth["cli"];
  health(): ProviderHealth;
  /**
   * Reads the runtime's own shipped skills without making a model request.
   * Returning undefined means the runtime cannot be queried yet (for example,
   * before sign-in), so callers should not cache an empty list.
   */
  readOfficialSkills(): Promise<InstalledOfficialSkill[] | undefined>;
  /**
   * Lists chat-capable models from the runtime's own subscription/login
   * catalog (never making an inference request).
   */
  listNativeModels(
    profile: AgentProfileLocalConfig,
  ): Promise<AgentModelOption[]>;
}
