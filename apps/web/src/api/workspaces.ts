import type {
  WorkspaceDirectoryEntry,
  WorkspaceFileRead,
  WorkspaceMigration,
  WorkspaceMigrationPurgePreview,
  WorkspaceProjection,
  WorkspaceRelinkResult,
  WorkspaceRelinkSuggestion,
  WorkspaceTreeEntry,
} from "@bd777/foundry-protocol";
import type {
  CreateWorkspaceInput,
  ListWorkspaceSubdirectoriesInput,
  ReadWorkspaceFileInput,
  WorkspaceInspection,
} from "../api-types";
import { apiBaseUrl } from "../lib/api-base-url";
import { deviceFileIntentHeaders } from "./devices";
import { forgetWorkspacePreloads } from "./foundry-data";
import { apiErrorOf, apiFetch, request, type RequestOptions } from "./http";

const workspacePath = (workspaceId: string) =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}`;

export function inspectWorkspace(
  workspaceId: string,
  rescan = false,
): Promise<WorkspaceInspection> {
  const path = `${workspacePath(workspaceId)}/inspection`;
  return rescan ? request("POST", `${path}/rescan`) : request("GET", path);
}

export function createWorkspace(
  input: CreateWorkspaceInput,
): Promise<WorkspaceProjection> {
  return request("POST", "/api/workspaces", { body: input });
}

export async function deleteWorkspace(
  workspaceId: string,
): Promise<WorkspaceProjection> {
  const workspace = await request<WorkspaceProjection>(
    "DELETE",
    workspacePath(workspaceId),
  );
  forgetWorkspacePreloads();
  return workspace;
}

export async function renameWorkspace(
  workspaceId: string,
  name: string,
): Promise<WorkspaceProjection> {
  const workspace = await request<WorkspaceProjection>(
    "PATCH",
    workspacePath(workspaceId),
    { body: { name } },
  );
  forgetWorkspacePreloads();
  return workspace;
}

/**
 * Points a workspace at its folder's new path on its device: the same
 * workspace, with its chats, sessions, Issues and settings.
 */
export async function relinkWorkspace(
  workspaceId: string,
  path: string,
): Promise<WorkspaceRelinkResult> {
  const result = await request<WorkspaceRelinkResult>(
    "POST",
    `${workspacePath(workspaceId)}/relink`,
    { body: { path } },
  );
  forgetWorkspacePreloads();
  return result;
}

/** Folders on the workspace's device that look like its moved folder. */
export async function listWorkspaceRelinkSuggestions(
  workspaceId: string,
  options: RequestOptions = {},
): Promise<WorkspaceRelinkSuggestion[]> {
  const answer = await request<{
    suggestions?: WorkspaceRelinkSuggestion[] | null;
  }>("GET", `${workspacePath(workspaceId)}/relink-suggestions`, options);
  return answer.suggestions ?? [];
}

const migrationsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/migrations`;

/**
 * Starts moving a workspace, same id and history, to a folder on another
 * device. The answer comes at once; the checks run after it.
 */
export function startWorkspaceMigration(
  workspaceId: string,
  input: { targetDeviceId: string; targetPath: string },
): Promise<WorkspaceMigration> {
  return request("POST", migrationsPath(workspaceId), { body: input });
}

export function getWorkspaceMigration(
  workspaceId: string,
  migrationId: string,
  options: RequestOptions = {},
): Promise<WorkspaceMigration> {
  return request(
    "GET",
    `${migrationsPath(workspaceId)}/${encodeURIComponent(migrationId)}`,
    options,
  );
}

/** Asks a move to stop before the switch; the partial copy is removed. */
export function cancelWorkspaceMigration(
  workspaceId: string,
  migrationId: string,
): Promise<WorkspaceMigration> {
  return request(
    "POST",
    `${migrationsPath(workspaceId)}/${encodeURIComponent(migrationId)}/cancel`,
  );
}

/**
 * Deletes the old copy a complete move left on the source device; with
 * `confirm` false it only lists what would go and what changed since.
 */
export function purgeWorkspaceMigrationSource(
  workspaceId: string,
  migrationId: string,
  input: { confirm: boolean; includeChanged?: boolean },
): Promise<WorkspaceMigrationPurgePreview> {
  return request(
    "POST",
    `${migrationsPath(workspaceId)}/${encodeURIComponent(migrationId)}/purge-source`,
    { body: input },
  );
}

export function listWorkspaceSubdirectories(
  input: ListWorkspaceSubdirectoriesInput,
): Promise<WorkspaceDirectoryEntry[]> {
  return request("POST", "/api/workspaces/subdirectories", { body: input });
}

export function readWorkspaceFile(
  input: ReadWorkspaceFileInput,
  options: RequestOptions = {},
): Promise<WorkspaceFileRead> {
  const params = new URLSearchParams({
    path: input.path,
    workspaceId: input.workspaceId,
  });
  return request(
    "GET",
    `/api/workspace-files/read?${params.toString()}`,
    options,
  );
}

export function listWorkspaceTree(
  input: { workspaceId: string; path?: string },
  options: RequestOptions = {},
): Promise<WorkspaceTreeEntry[]> {
  const params = new URLSearchParams({
    path: input.path ?? "",
    workspaceId: input.workspaceId,
  });
  return request(
    "GET",
    `/api/workspace-files/tree?${params.toString()}`,
    options,
  );
}

export function localImageUrl(path: string): string {
  const params = new URLSearchParams({ path });
  return `${apiBaseUrl}/api/local-files/image?${params.toString()}`;
}

/**
 * Reads an image by its URL (`localImageUrl`, a session frame's): `variant`
 * asks for a smaller derivative, `fresh` reads past the browser's and the
 * server's caches.
 */
export function fetchImage(
  source: string,
  {
    variant,
    fresh = false,
    signal,
  }: {
    variant?: "preview" | "placeholder";
    fresh?: boolean;
    signal: AbortSignal;
  },
): Promise<Response> {
  return apiFetch(
    `${source}${variant ? `&variant=${variant}` : ""}${fresh ? "&refresh=1" : ""}`,
    { signal, cache: fresh ? "reload" : "default" },
  );
}

export interface FileDownloadMetadata {
  contentType: string;
  size?: number;
}

function fileDownloadRequest(target: {
  deviceId?: string;
  path: string;
  workspaceId?: string;
  sessionId?: string;
}) {
  const { deviceId, path, workspaceId, sessionId } = target;
  const params = new URLSearchParams({ path });
  if (!sessionId && !deviceId) params.set("workspaceId", workspaceId ?? "");
  const endpoint = deviceId
    ? `/api/devices/${encodeURIComponent(deviceId)}/files/download`
    : sessionId
      ? `/api/agent-sessions/${encodeURIComponent(sessionId)}/files/download`
      : "/api/workspace-files/download";
  return {
    endpoint,
    url: `${apiBaseUrl}${endpoint}?${params}`,
    headers: deviceId ? { headers: deviceFileIntentHeaders } : {},
  };
}

/**
 * Reads a download's server-detected type and size without streaming its
 * bytes. The endpoint returns an image type only after checking its bytes.
 */
export async function fetchFileDownloadMetadata(
  target: {
    deviceId?: string;
    path: string;
    workspaceId?: string;
    sessionId?: string;
  },
  signal: AbortSignal,
): Promise<FileDownloadMetadata> {
  const request = fileDownloadRequest(target);
  const response = await apiFetch(request.url, {
    method: "HEAD",
    signal,
    cache: "no-store",
    ...request.headers,
  });
  if (!response.ok)
    throw apiErrorOf(await response.text(), request.endpoint, response.status);
  const rawLength =
    response.headers.get("X-Foundry-File-Size") ??
    response.headers.get("Content-Length");
  const length =
    rawLength === null || rawLength.trim() === ""
      ? Number.NaN
      : Number(rawLength);
  return {
    contentType: response.headers.get("Content-Type") ?? "",
    size: Number.isSafeInteger(length) && length >= 0 ? length : undefined,
  };
}

/**
 * Starts downloading a file of a workspace, a session, or a device outside
 * its workspaces: the response, whose body the caller reads with its
 * progress; the server's refusal as its error.
 */
export async function fetchFileDownload(
  target: {
    deviceId?: string;
    path: string;
    workspaceId?: string;
    sessionId?: string;
  },
  signal: AbortSignal,
): Promise<Response> {
  const request = fileDownloadRequest(target);
  const response = await apiFetch(request.url, {
    signal,
    cache: "no-store",
    ...request.headers,
  });
  if (!response.ok)
    throw apiErrorOf(await response.text(), request.endpoint, response.status);
  return response;
}

/**
 * A folder's zip being built on its device, or ready to download. `bytes`
 * counts the source bytes read so far; `archiveBytes` is the zip's size once
 * `state` is `ready`. `code` says why a job `failed`: `too_large` and
 * `too_many_files` (the limits), `no_space` (the device's disk), `not_found`,
 * `busy` (the device is already zipping), or `error`.
 */
export interface WorkspaceArchive {
  archiveId: string;
  state: "running" | "ready" | "failed" | "cancelled";
  name: string;
  files: number;
  bytes: number;
  archiveBytes?: number;
  /** What the device found to zip, once it has counted: for progress. */
  totalFiles?: number;
  totalBytes?: number;
  code?: string;
  error?: string;
}

const archivesPath = "/api/workspace-files/archives";

export function startWorkspaceArchive(
  input: { workspaceId: string; path: string },
  options: RequestOptions = {},
): Promise<WorkspaceArchive> {
  const params = new URLSearchParams({
    path: input.path,
    workspaceId: input.workspaceId,
  });
  return request("POST", `${archivesPath}?${params}`, options);
}

export function getWorkspaceArchive(
  input: { workspaceId: string; archiveId: string },
  options: RequestOptions = {},
): Promise<WorkspaceArchive> {
  const params = new URLSearchParams({ workspaceId: input.workspaceId });
  return request(
    "GET",
    `${archivesPath}/${encodeURIComponent(input.archiveId)}?${params}`,
    options,
  );
}

/** Stops a running zip and removes it from the device. */
export function cancelWorkspaceArchive(
  input: { workspaceId: string; archiveId: string },
  options: RequestOptions = {},
): Promise<void> {
  const params = new URLSearchParams({ workspaceId: input.workspaceId });
  return request(
    "DELETE",
    `${archivesPath}/${encodeURIComponent(input.archiveId)}?${params}`,
    options,
  );
}

/**
 * A one-use address the browser's own download manager fetches: it writes
 * the file to disk and shows its progress, so the page holds none of it.
 * `url` is relative to the API's origin (see `startNativeDownload`).
 */
export interface DownloadLink {
  url: string;
  expiresAt: string;
  name: string;
  size: number;
}

/** A finished zip's download link. Refusals are the server's errors. */
export function createArchiveDownloadLink(
  input: { workspaceId: string; archiveId: string },
  options: RequestOptions = {},
): Promise<DownloadLink> {
  const params = new URLSearchParams({ workspaceId: input.workspaceId });
  return request(
    "POST",
    `${archivesPath}/${encodeURIComponent(input.archiveId)}/download-link?${params}`,
    options,
  );
}

/** A workspace file's download link; the path is relative to the workspace. */
export function createWorkspaceFileDownloadLink(
  input: { workspaceId: string; path: string },
  options: RequestOptions = {},
): Promise<DownloadLink> {
  const params = new URLSearchParams({
    path: input.path,
    workspaceId: input.workspaceId,
  });
  return request(
    "POST",
    `/api/workspace-files/download-link?${params}`,
    options,
  );
}

/** A session's file's download link, read through the session's ledger. */
export function createSessionFileDownloadLink(
  input: { sessionId: string; path: string },
  options: RequestOptions = {},
): Promise<DownloadLink> {
  const params = new URLSearchParams({ path: input.path });
  return request(
    "POST",
    `/api/agent-sessions/${encodeURIComponent(input.sessionId)}/files/download-link?${params}`,
    options,
  );
}

/** Hands a download link to the browser: its download manager takes over. */
export function startNativeDownload(link: DownloadLink): void {
  const anchor = document.createElement("a");
  anchor.href = `${apiBaseUrl}${link.url}`;
  anchor.download = link.name;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
