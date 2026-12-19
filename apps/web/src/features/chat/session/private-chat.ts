import { useState } from "react";
import {
  platformForDeviceSystem,
  type AgentSession,
  type DeviceProjection,
} from "@bd777/foundry-protocol";
import type { ComposerPrivateMode } from "../../../components/agent-runtime/agent-runtime-controls";
import { i18n } from "../../../i18n";

/** What a device's worker declares when it can sandbox a private chat. */
export const privateSessionsCapability = "private_sessions";
/** What every worker that can delete a session's files declares. */
const sessionPurgeCapability = "session_purge";

type PrivateChatDevice = Pick<
  DeviceProjection,
  "capabilities" | "label" | "status" | "system"
>;

/** A chat the person started private: any of its sessions says so. */
export function isPrivateThread(
  sessions: readonly Pick<AgentSession, "private">[],
): boolean {
  return sessions.some((session) => session.private === true);
}

/** Whether the device's worker can run a private chat (its sandbox). */
export function deviceRunsPrivateChats(
  device: Pick<DeviceProjection, "capabilities"> | undefined,
): boolean {
  return device?.capabilities?.includes(privateSessionsCapability) ?? false;
}

/**
 * Why a private chat cannot start on the device now, or undefined when it
 * can: Windows has no sandbox for it; a worker that can delete session files
 * but not sandbox one lacks its sandbox; an older worker needs an update; an
 * offline device cannot start one (the server refuses it).
 */
export function privateChatUnavailableReason(
  device: PrivateChatDevice | undefined,
): string | undefined {
  const name = device?.label || i18n.t("chat:thread.deviceFallback");
  if (platformForDeviceSystem(device?.system).id === "windows")
    return i18n.t("chat:privateChat.unavailable.windows");
  if (!deviceRunsPrivateChats(device))
    return device?.capabilities?.includes(sessionPurgeCapability)
      ? i18n.t("chat:privateChat.unavailable.sandboxNotReady", {
          device: name,
        })
      : i18n.t("chat:privateChat.unavailable.workerUpdate", { device: name });
  if (device?.status !== "connected")
    return i18n.t("chat:privateChat.unavailable.offline", { device: name });
  return undefined;
}

/**
 * The composer's private toggle for a new chat (`offered`), disabled with
 * why while the workspace's device cannot start one. A toggle already on
 * stays on, so a chat meant to be private is never sent as an ordinary one;
 * the person can still turn it off. `reset` turns it off (a private chat
 * started, a new chat or another workspace opened).
 */
export function usePrivateDraft(
  offered: boolean,
  device: PrivateChatDevice | undefined,
): { draft?: ComposerPrivateMode; reset: () => void } {
  const [on, setOn] = useState(false);
  const reset = () => setOn(false);
  if (!offered) return { reset };
  return {
    draft: {
      on,
      onChange: setOn,
      disabledReason: privateChatUnavailableReason(device),
    },
    reset,
  };
}
