import type {
  AgentProfileProjection,
  NativeRuntimeId,
} from "@bd777/foundry-protocol";

export type RuntimeKind = AgentProfileProjection["runtime"] | "mock";

export interface SteerCapabilities {
  /** Mid-turn delivery modes supported while a turn runs ("turn_end" is always supported). */
  readonly modes: readonly ("boundary" | "interrupt")[];
  readonly interruptBehavior: "preempt" | "queue_next" | "none";
  readonly boundarySettleMs: number;
}

export interface RuntimeCapabilities {
  readonly hasBuiltinSkills: boolean;
  readonly hasOfficialSkills: boolean;
  readonly steer: SteerCapabilities;
  readonly supportsSubagents: boolean;
  readonly supportsApiEndpoints: boolean;
  readonly supportsAutoDispatch: boolean;
  readonly goalControl: "rpc" | "command" | "none";
}

export interface RuntimeMeta {
  label: string;
  mark: string;
  /** The agent product's own name, e.g. "Claude Code". */
  productName: string;
}

export interface RuntimeDescriptor extends RuntimeMeta {
  readonly id: RuntimeKind;
  readonly capabilities: RuntimeCapabilities;
}

const nativeRegistry: Record<NativeRuntimeId, RuntimeDescriptor> = {
  claude: {
    id: "claude",
    // i18n-ignore: runtime brand name
    label: "Claude",
    // i18n-ignore: runtime brand name
    mark: "C",
    // i18n-ignore: runtime brand name
    productName: "Claude Code",
    capabilities: {
      hasBuiltinSkills: true,
      hasOfficialSkills: true,
      steer: {
        modes: ["boundary", "interrupt"],
        interruptBehavior: "queue_next",
        boundarySettleMs: 0,
      },
      supportsSubagents: true,
      supportsApiEndpoints: true,
      supportsAutoDispatch: true,
      goalControl: "command",
    },
  },
  codex: {
    id: "codex",
    // i18n-ignore: runtime brand name
    label: "Codex",
    // i18n-ignore: runtime brand name
    mark: "Cx",
    // i18n-ignore: runtime brand name
    productName: "Codex",
    capabilities: {
      hasBuiltinSkills: true,
      hasOfficialSkills: true,
      steer: {
        modes: ["boundary", "interrupt"],
        interruptBehavior: "preempt",
        boundarySettleMs: 1000,
      },
      supportsSubagents: false,
      supportsApiEndpoints: true,
      supportsAutoDispatch: true,
      goalControl: "rpc",
    },
  },
  antigravity: {
    id: "antigravity",
    // i18n-ignore: runtime brand name
    label: "Antigravity",
    // i18n-ignore: runtime brand name
    mark: "Ag",
    // i18n-ignore: runtime brand name
    productName: "Antigravity",
    capabilities: {
      hasBuiltinSkills: true,
      hasOfficialSkills: true,
      steer: {
        modes: ["boundary", "interrupt"],
        interruptBehavior: "preempt",
        boundarySettleMs: 0,
      },
      supportsSubagents: true,
      supportsApiEndpoints: false,
      supportsAutoDispatch: true,
      goalControl: "command",
    },
  },
};

const mockDescriptor: RuntimeDescriptor = {
  id: "mock",
  // i18n-ignore: runtime brand name
  label: "Mock",
  // i18n-ignore: runtime brand name
  mark: "M",
  // i18n-ignore: runtime brand name
  productName: "Mock",
  capabilities: {
    hasBuiltinSkills: false,
    hasOfficialSkills: false,
    steer: {
      modes: [],
      interruptBehavior: "none",
      boundarySettleMs: 0,
    },
    supportsSubagents: false,
    supportsApiEndpoints: false,
    supportsAutoDispatch: false,
    goalControl: "none",
  },
};

const noCapabilities: RuntimeCapabilities = mockDescriptor.capabilities;

export const nativeRuntimeIds: readonly NativeRuntimeId[] = [
  "claude",
  "codex",
  "antigravity",
];

export function isNativeRuntime(
  value: string | undefined,
): value is NativeRuntimeId {
  return typeof value === "string" && Object.hasOwn(nativeRegistry, value);
}

export function runtimeDescriptor(runtime: RuntimeKind): RuntimeDescriptor {
  return runtime === "mock" ? mockDescriptor : nativeRegistry[runtime];
}

export function runtimeMeta(runtime: RuntimeKind): RuntimeMeta {
  return runtimeDescriptor(runtime);
}

export function runtimeCapabilities(
  runtime: string | undefined,
): RuntimeCapabilities {
  return isNativeRuntime(runtime)
    ? nativeRegistry[runtime].capabilities
    : noCapabilities;
}

export function isSteerableRuntime(
  runtime: string | undefined,
): runtime is NativeRuntimeId {
  return (
    isNativeRuntime(runtime) &&
    nativeRegistry[runtime].capabilities.steer.modes.length > 0
  );
}
