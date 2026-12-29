/** Provider-independent update state machine; no model inference. */
import { tryMaintainRuntime } from "./maintenance.js";
import {
  runtimeUpdateState,
  saveRuntimeUpdate,
  type RuntimeUpdateState,
} from "./state.js";
import { redactSecrets } from "../../platform/secret-redaction.js";
import { exponentialBackoffMs } from "../../platform/backoff.js";

export const incompatibleTargetCooldownMs = 24 * 60 * 60_000;

/**
 * A build that something this device relies on refuses, such as a gateway
 * that answers 422 to versions it has not verified. The active runtime stays,
 * and each try costs an install and a model request, so the same version waits
 * for the cooldown; a newer one is tried at once.
 */
export class IncompatibleRuntimeError extends Error {
  override name = "IncompatibleRuntimeError";
}

export interface UpdatePlan {
  current: string;
  target: string;
  sdkTarget?: string;
  needed: boolean;
  external?: string;
  /** Install a Foundry-managed copy even when the found one is the target. */
  managed?: boolean;
}
export interface AgentUpdateAdapter {
  id: string;
  inspect(): Promise<UpdatePlan | undefined>;
  update(plan: UpdatePlan): Promise<void>;
  /**
   * Removes superseded installs; called with the maintenance gate held and no
   * agent work running. Returns what it removed, for the log.
   */
  prune?(): string[];
}
export interface UpdateDependencies {
  maintain: typeof tryMaintainRuntime;
  read: typeof runtimeUpdateState;
  write: typeof saveRuntimeUpdate;
  now: () => number;
  busy: () => boolean;
}
const defaults: UpdateDependencies = {
  maintain: tryMaintainRuntime,
  read: runtimeUpdateState,
  write: saveRuntimeUpdate,
  now: Date.now,
  busy: () => false,
};

function prune(adapter: AgentUpdateAdapter): void {
  if (!adapter.prune) return;
  try {
    const removed = adapter.prune();
    if (removed.length)
      console.log(
        `Removed superseded ${adapter.id} runtime installs: ${removed.join(", ")}`,
      );
  } catch (error) {
    console.error(
      `Pruning superseded ${adapter.id} runtime installs failed: ${redactSecrets(String(error))}`,
    );
  }
}

function reportBookkeepingFailure(
  action: "read" | "write",
  runtime: string,
  error: unknown,
): void {
  console.error(
    `${action === "read" ? "Reading" : "Writing"} ${runtime} runtime-update bookkeeping failed: ${redactSecrets(String(error))}`,
  );
}

export async function updateAgentRuntime(
  adapter: AgentUpdateAdapter,
  overrides: Partial<UpdateDependencies> = {},
): Promise<void> {
  const deps = { ...defaults, ...overrides };
  const read = () => {
    try {
      return deps.read(adapter.id);
    } catch (error) {
      reportBookkeepingFailure("read", adapter.id, error);
      return undefined;
    }
  };
  const previous = read();
  if ((previous?.nextCheckAt ?? 0) > deps.now()) return;
  let state: RuntimeUpdateState = {
    ...previous,
    state: "checking",
    checkedAt: new Date(deps.now()).toISOString(),
  };
  const save = (change: Partial<RuntimeUpdateState>) => {
    state = { ...state, ...change };
    try {
      deps.write(adapter.id, state);
    } catch (error) {
      reportBookkeepingFailure("write", adapter.id, error);
    }
  };
  let release: (() => void) | undefined;
  let plan: UpdatePlan | undefined;
  let nextCheckAt =
    deps.now() + 6 * 60 * 60_000 + Math.floor(Math.random() * 300_000);
  try {
    save({ detail: undefined });
    plan = await adapter.inspect();
    nextCheckAt =
      deps.now() + 6 * 60 * 60_000 + Math.floor(Math.random() * 300_000);
    if (!plan) {
      save({
        state: "external",
        detail:
          "Runtime is not installed; automatic updates do not install new agents.",
        nextCheckAt,
      });
      return;
    }
    save({
      current: plan.current,
      target: plan.target,
      sdkTarget: plan.sdkTarget,
    });
    if (plan.external) {
      save({ state: "external", detail: plan.external, nextCheckAt });
      return;
    }
    if (!plan.needed) {
      save({
        state: "current",
        detail: undefined,
        failureCount: 0,
        incompatibleTarget: undefined,
        incompatibleUntil: undefined,
        nextCheckAt,
      });
      // Installs left by earlier releases go once nothing runs on this runtime.
      if (adapter.prune) {
        release = await deps.maintain(adapter.id);
        if (release && !deps.busy()) prune(adapter);
      }
      return;
    }
    if (
      previous?.incompatibleTarget === plan.target &&
      (previous.incompatibleUntil ?? 0) > deps.now()
    ) {
      save({ state: "failed", detail: previous.detail, nextCheckAt });
      return;
    }
    release = await deps.maintain(adapter.id);
    if (!release) {
      save({
        state: "waiting_idle",
        detail: "Active agent work is still using this runtime.",
        nextCheckAt: deps.now() + 60_000,
      });
      return;
    }
    // Another controller may have activated the target while we discovered it.
    const latest = read();
    if (
      latest?.state === "current" &&
      latest.target === plan.target &&
      latest.sdkTarget === plan.sdkTarget
    )
      return;
    if (deps.busy()) {
      save({
        state: "waiting_idle",
        detail: "Existing native or background processes are still active.",
        nextCheckAt: deps.now() + 60_000,
      });
      return;
    }
    save({ state: "updating", nextCheckAt: undefined });
    await adapter.update(plan);
    save({
      state: "current",
      failureCount: 0,
      current: plan.target,
      detail: undefined,
      incompatibleTarget: undefined,
      incompatibleUntil: undefined,
      nextCheckAt,
    });
    prune(adapter);
  } catch (error) {
    const refused = error instanceof IncompatibleRuntimeError;
    save({
      state: "failed",
      detail: redactSecrets(refused ? error.message : String(error)).slice(
        0,
        1000,
      ),
      failureCount: (previous?.failureCount ?? 0) + 1,
      incompatibleTarget: refused ? plan?.target : undefined,
      incompatibleUntil: refused
        ? deps.now() + incompatibleTargetCooldownMs
        : undefined,
      nextCheckAt: refused
        ? nextCheckAt
        : deps.now() +
          exponentialBackoffMs(
            previous?.failureCount ?? 0,
            30 * 60_000,
            6 * 60 * 60_000,
          ),
    });
  } finally {
    release?.();
  }
}
