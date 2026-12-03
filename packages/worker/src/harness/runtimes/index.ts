import type { NativeRuntimeId } from "@bd777/foundry-protocol";
import { antigravityHarnessRuntime } from "./antigravity.js";
import { claudeHarnessRuntime } from "./claude.js";
import { codexHarnessRuntime } from "./codex.js";
import type { HarnessRuntimeAdapter } from "./types.js";

export type { HarnessRuntimeAdapter, InstalledOfficialSkill } from "./types.js";

const adapters: Record<NativeRuntimeId, HarnessRuntimeAdapter> = {
  claude: claudeHarnessRuntime,
  codex: codexHarnessRuntime,
  antigravity: antigravityHarnessRuntime,
};

const ordered: readonly HarnessRuntimeAdapter[] = [
  adapters.claude,
  adapters.codex,
  adapters.antigravity,
];

export const nativeRuntimeIds: readonly NativeRuntimeId[] = ordered.map(
  (adapter) => adapter.id,
);

export function isNativeRuntimeId(value: unknown): value is NativeRuntimeId {
  return typeof value === "string" && Object.hasOwn(adapters, value);
}

export function getHarnessRuntime(id: NativeRuntimeId): HarnessRuntimeAdapter {
  return adapters[id];
}

export function allHarnessRuntimes(): readonly HarnessRuntimeAdapter[] {
  return ordered;
}
