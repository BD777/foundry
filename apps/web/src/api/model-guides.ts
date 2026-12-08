import type {
  ModelGuide,
  ModelGuideUpsertInput,
  ModelTaskVocabulary,
  ModelGuideDetail,
  ModelGuideList,
  ModelGuideResolution,
  ModelGuideRevision,
  ModelObservationPage,
} from "@bd777/foundry-protocol";
import { ApiError, request } from "./http";

export interface ModelGuideTarget {
  providerKind: string;
  providerId: string;
  runtime: string;
  model: string;
}

const guidePath = (id: string) => `/api/model-guides/${encodeURIComponent(id)}`;

export function listModelGuides(taskType?: string): Promise<ModelGuideList> {
  const query = taskType ? `?${new URLSearchParams({ taskType })}` : "";
  return request("GET", `/api/model-guides${query}`);
}

export function getModelTaskVocabulary() {
  return request<ModelTaskVocabulary>("GET", "/api/model-guides/vocabulary");
}

export async function saveModelGuide(input: ModelGuideUpsertInput) {
  try {
    const result = await request<{ guide: ModelGuide }>(
      "PUT",
      guidePath(input.id),
      { body: input },
    );
    return { guide: result.guide, conflict: false as const };
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === "revision_conflict" &&
      error.details?.guide
    ) {
      return {
        guide: error.details.guide as ModelGuide,
        conflict: true as const,
      };
    }
    throw error;
  }
}

export function getModelGuide(id: string): Promise<ModelGuideDetail> {
  return request("GET", guidePath(id));
}

export function getModelGuideRevision(
  id: string,
  revision: number,
): Promise<ModelGuideRevision> {
  return request("GET", `${guidePath(id)}/revisions/${revision}`);
}

export function listModelGuideObservations(
  id: string,
  { offset = 0, limit = 20 }: { offset?: number; limit?: number } = {},
): Promise<ModelObservationPage> {
  return request(
    "GET",
    `${guidePath(id)}/observations?offset=${offset}&limit=${limit}`,
  );
}

export function resolveModelGuide(
  target: ModelGuideTarget,
): Promise<ModelGuideResolution> {
  return request(
    "GET",
    `/api/model-guides/resolve?${new URLSearchParams({ ...target })}`,
  );
}

/** Resolves many provider models at once; the answers keep the order asked. */
export function resolveModelGuides(
  targets: ModelGuideTarget[],
): Promise<{ resolutions: ModelGuideResolution[] }> {
  return request("POST", "/api/model-guides/resolve", { body: { targets } });
}
