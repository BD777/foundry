import type {
  AgentProfileProjection,
  AgentSessionEvent,
  DeviceProjection,
  ObservedAccountUsage,
} from "@bd777/foundry-protocol";

export interface AccountUsageTarget {
  deviceId: string;
  profileId: string;
  runtime: AgentProfileProjection["runtime"];
  generation: string;
  online: boolean;
}

export function accountUsageTarget(
  profile: AgentProfileProjection | undefined,
  devices: readonly DeviceProjection[],
): AccountUsageTarget | undefined {
  if (
    !profile ||
    profile.connectionType !== "local_login" ||
    profile.baseUrl ||
    profile.origin !== "device" ||
    !profile.runtimeGeneration
  )
    return;
  const device = devices.find((row) => row.id === profile.deviceId);
  // Device ownership is distinct from workspace membership or execution access.
  if (device?.owned !== true) return;
  return {
    deviceId: device.id,
    profileId: profile.id,
    runtime: profile.runtime,
    generation: profile.runtimeGeneration,
    online: device.status === "connected",
  };
}
export function accountUsageKey(target: AccountUsageTarget): string {
  return JSON.stringify([
    target.deviceId,
    target.profileId,
    target.runtime,
    target.generation,
  ]);
}

export function latestObservedAccountUsage(
  events: readonly AgentSessionEvent[] | undefined,
): ObservedAccountUsage | undefined {
  let latest: ObservedAccountUsage | undefined;
  let latestAt = -Infinity;
  for (const event of events ?? []) {
    const usage = event.metadata?.accountUsage;
    if (!usage?.windows.length) continue;
    const at = Date.parse(usage.observedAt);
    if (at >= latestAt) {
      latest = usage;
      latestAt = at;
    }
  }
  return latest;
}
