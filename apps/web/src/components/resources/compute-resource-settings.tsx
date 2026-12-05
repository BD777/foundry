import type {
  ResourceInstance,
  ResourceSourceStatus,
} from "@bd777/foundry-protocol";
import { ResourceComputeAccess } from "./resource-compute-access";
import {
  ResourceWorkspacePolicy,
  type ResourceWorkspaceChoice,
} from "./resource-workspace-policy";

/** Device settings shown with its compute resource. */
export function ComputeResourceSettings({
  instance,
  status,
  disabled,
  workspaces,
  onChanged,
}: {
  instance: ResourceInstance;
  status?: ResourceSourceStatus;
  disabled?: boolean;
  workspaces: readonly ResourceWorkspaceChoice[];
  onChanged: () => void;
}) {
  return (
    <>
      <ResourceComputeAccess
        allowed={status?.allowRemoteCommands ?? false}
        computeSlots={status?.computeSlots ?? 0}
        disabled={disabled}
        instance={instance}
        onChanged={onChanged}
      />
      <ResourceWorkspacePolicy
        allow={status?.allowWorkspaces ?? []}
        deny={status?.denyWorkspaces ?? []}
        disabled={disabled}
        instance={instance}
        workspaces={workspaces}
        onChanged={onChanged}
      />
    </>
  );
}
