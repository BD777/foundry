import type { AgentProjection } from "@bd777/foundry-protocol";
import { i18n } from "../../../i18n";
import { shortUnavailableReason } from "../../../lib/agent-picker";

/** Why the composer's agent takes no message now, or undefined when it does. */
export function chatSendDisabledReason({
  agent,
  agentMissing,
  deviceOnline,
}: {
  agent?: AgentProjection;
  agentMissing: boolean;
  deviceOnline: boolean;
}): string | undefined {
  // ChatDeviceNote already explains the offline device.
  if (!deviceOnline) return undefined;
  if (!agent)
    return agentMissing ? i18n.t("agents:picker.chatAgentGone") : undefined;
  if (agent.status === "healthy") return undefined;
  return agent.status === "unavailable" && agent.statusDetail
    ? i18n.t("agents:picker.unavailableBecause", {
        reason: agent.statusDetail,
      })
    : shortUnavailableReason(agent.status, agent.statusDetail);
}
