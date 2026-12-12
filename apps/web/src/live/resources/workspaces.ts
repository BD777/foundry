import type {
  ExternalConnectionSetupDetail,
  ServiceTunnelList,
  SessionWork,
  WorkspaceMigration,
  WorkspaceUpkeep,
} from "@bd777/foundry-protocol";
import {
  getExternalConnectionSetup,
  getWorkspaceMigration,
  listServiceTunnels,
  listWorkspaceServices,
  listWorkspaceUpkeep,
} from "../../api";
import {
  migrationActive,
  newerMigration,
} from "../../lib/workspace-migration-state";
import { defineLiveResource } from "../define";

// What a workspace's device knows and does not report: services and tunnels
// are polled while shown; a move, a connection setup and upkeep jobs are
// followed while they are under way. No stream event announces any of them.

/** Persistent services of a workspace (the device's inventory), every 3 s while shown. */
export const workspaceServices = defineLiveResource<
  SessionWork[],
  { workspaceId: string }
>({
  name: "workspaceServices",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: async ({ workspaceId }) => {
    const result = await listWorkspaceServices(workspaceId);
    if (!Array.isArray(result))
      throw new Error("Invalid workspace service inventory");
    return result;
  },
  fallback: { pollMs: 3_000, whileStreamDown: false },
});

/** Service mappings of a workspace and the ports found listening, every 5 s while shown. */
export const serviceTunnels = defineLiveResource<
  ServiceTunnelList,
  { workspaceId: string }
>({
  name: "serviceTunnels",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: async ({ workspaceId }) => {
    const result = await listServiceTunnels(workspaceId);
    if (
      !result ||
      !Array.isArray(result.items) ||
      !Array.isArray(result.targets)
    )
      throw new Error("Invalid service mapping inventory");
    return result;
  },
  fallback: { pollMs: 5_000, whileStreamDown: false },
});

/** How often an open dialog reads a move under way. */
export const migrationPollMs = 2_000;

/**
 * A workspace move, read every couple of seconds while it is under way. A
 * one-shot operation: it keeps reading in a hidden tab. An older reading
 * never replaces a newer one (the answers of start and cancel are written
 * by the dialog).
 */
export const workspaceMigration = defineLiveResource<
  WorkspaceMigration,
  { workspaceId: string; migrationId: string }
>({
  name: "workspaceMigration",
  scope: "workspace",
  key: ({ workspaceId, migrationId }) => `${workspaceId}\u0000${migrationId}`,
  read: async ({ workspaceId, migrationId }, signal, current) => {
    const next = await getWorkspaceMigration(workspaceId, migrationId, {
      signal,
    });
    return current && !newerMigration(current, next) ? current : next;
  },
  fallback: {
    pollMs: (migration) =>
      migration && !migrationActive(migration) ? undefined : migrationPollMs,
    pollWhenHidden: true,
    whileStreamDown: false,
  },
});

/** The output of the setup run the dialog follows, grown by each read. */
export interface SetupRunOutput {
  runId: string;
  text: string;
  after: number;
  truncated: boolean;
}

export interface ExternalConnectionSetupReading {
  detail: ExternalConnectionSetupDetail;
  /** The tracked run's output so far; the next read continues after it. */
  output?: SetupRunOutput;
}

/** Quickly while something runs or waits, slowly once the connection is ready. */
export function setupPollMs(
  reading: ExternalConnectionSetupReading | undefined,
): number {
  return reading?.detail.offer.stage === "ready" &&
    reading.detail.run?.state !== "running"
    ? 10_000
    : 2_000;
}

/** The output after one more read of the run: appended when it continues, replaced by another run's. */
export function growOutput(
  current: SetupRunOutput | undefined,
  run: NonNullable<ExternalConnectionSetupDetail["run"]>,
): SetupRunOutput | undefined {
  if (current?.runId === run.runId)
    return run.offset === current.after
      ? {
          ...current,
          text: current.text + run.output,
          after: run.nextOffset,
          truncated: current.truncated || Boolean(run.truncated),
        }
      : current;
  return {
    runId: run.runId,
    text: run.output,
    after: run.nextOffset,
    truncated: Boolean(run.truncated),
  };
}

/**
 * An external connection's setup on a device: its progress and the output
 * of the run being followed. One-shot while the person sets it up, so it
 * keeps reading in a hidden tab.
 */
export const externalConnectionSetup = defineLiveResource<
  ExternalConnectionSetupReading,
  { deviceId: string; profileId: string }
>({
  name: "externalConnectionSetup",
  scope: "device",
  key: ({ deviceId, profileId }) => `${deviceId}\u0000${profileId}`,
  read: async ({ deviceId, profileId }, _signal, current) => {
    const tracked = current?.output;
    const detail = await getExternalConnectionSetup(
      deviceId,
      profileId,
      tracked ? { runId: tracked.runId, after: tracked.after } : undefined,
    );
    return {
      detail,
      output: detail.run ? growOutput(tracked, detail.run) : tracked,
    };
  },
  fallback: {
    pollMs: setupPollMs,
    pollWhenHidden: true,
    whileStreamDown: false,
  },
});

/** Whether any review is at work or a suggested change is being applied. */
export function upkeepActive(upkeep: WorkspaceUpkeep | undefined): boolean {
  return (
    !!upkeep &&
    (upkeep.jobs.some((job) =>
      ["pending", "waiting", "starting", "running"].includes(job.status),
    ) ||
      upkeep.patches.some((patch) => patch.status === "applying"))
  );
}

/** A project's maintenance reviews and suggested changes, every 10 s while one is at work. */
export const workspaceUpkeep = defineLiveResource<
  WorkspaceUpkeep,
  { workspaceId: string }
>({
  name: "workspaceUpkeep",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: ({ workspaceId }) => listWorkspaceUpkeep(workspaceId),
  fallback: { pollMs: 10_000, while: upkeepActive, whileStreamDown: false },
});
