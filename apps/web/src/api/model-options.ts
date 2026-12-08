import type { ModelOptionsPage } from "@bd777/foundry-protocol";
import { request } from "./http";

export function getWorkspaceModelOptions(
  workspaceId: string,
  profileId: string,
  query?: { model?: string; cursor?: string },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ profileId });
  if (query?.model) params.set("model", query.model);
  if (query?.cursor) params.set("cursor", query.cursor);
  return request<ModelOptionsPage>(
    "GET",
    `/api/workspaces/${encodeURIComponent(workspaceId)}/model-options?${params}`,
    { signal },
  );
}
