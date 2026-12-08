import type {
  ModelProviderFacts,
  ModelProviderSettings,
} from "@bd777/foundry-protocol";
import { request } from "./http";

function factsPath(profileId: string, deviceId?: string) {
  const path = `/api/model-providers/${encodeURIComponent(profileId)}/facts`;
  return deviceId ? `${path}?${new URLSearchParams({ deviceId })}` : path;
}

export function getModelProviderFacts(profileId: string, deviceId?: string) {
  return request<ModelProviderFacts>("GET", factsPath(profileId, deviceId));
}

export function saveModelProviderFacts(
  profileId: string,
  deviceId: string | undefined,
  settings: ModelProviderSettings,
) {
  return request<ModelProviderFacts>("PUT", factsPath(profileId, deviceId), {
    body: settings,
  });
}
