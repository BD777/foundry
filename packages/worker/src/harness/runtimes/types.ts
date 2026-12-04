import type {
  AgentModelOption,
  NativeAccountInspection,
  NativeRuntimeId,
  OfficialSkill,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import type { AgentProfileLocalConfig } from "../profiles.js";

export interface InstalledOfficialSkill extends OfficialSkill {
  /** Codex: its SKILL.md, offered to the session by path. */
  path?: string;
}

export interface InspectAccountOptions {
  profileId?: string;
  source?: string;
  runtimeGeneration?: string;
  refresh?: boolean;
}

/**
 * Foundry-facing contract for each native runtime's harness operations
 * (CLI detection, local readiness, official bundled skills discovery,
 * native login model catalog, and subscription account/quota inspection).
 */
export interface HarnessRuntimeAdapter {
  readonly id: NativeRuntimeId;
  readonly displayName: string;
  cli(): ProviderHealth["cli"];
  health(): ProviderHealth;
  /** Clears any cached local login health after an account inspection. */
  clearCachedHealth?(): void;
  /**
   * Inspects the runtime's local subscription login and remaining quota
   * windows through the runtime's own CLI/SDK without making an inference call.
   */
  inspectAccount(
    options?: InspectAccountOptions,
  ): Promise<NativeAccountInspection>;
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
