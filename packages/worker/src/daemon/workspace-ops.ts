/**
 * Workspace operations — assets, skills, files, doctor, registration,
 * and daemon connection helpers.
 */

import { extensionConnectorDescriptors } from "../connectors/index.js";
import { reportedProviderProxies } from "../platform/provider-proxy.js";
import {
  instructionFileNames,
  instructionFileRevision,
} from "../workspace/workspace-context-revision.js";
import {
  chatFingerprint,
  chatUploads,
  reconcileWithServer,
  rememberUpload,
} from "./chat-uploads.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { windowsWindowAccessCapability } from "@bd777/foundry-protocol";
import type {
  AgentModelOption,
  AgentProfileProjection,
  AgentProjection,
  AssetProjection,
  ChatThread,
  DeviceProjection,
  ProviderHealth,
  WorkspaceDirectoryEntry,
  WorkspaceFileEntry,
  WorkspaceFileRead,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { nativeChatSnapshotForWorkspace } from "../session/chat/native-chat.js";
import {
  nativeChatsFromThread,
  scanNativeChatsForDaemon,
  type NativeChatScanInput,
  type NativeChatScanResult,
} from "../session/chat/native-chat-scan-thread.js";
import {
  readDaemonConfig,
  writeDaemonConfig,
  type DaemonConfig,
} from "../platform/config.js";
import { getJSON, postJSON } from "../transport/server-http.js";
import { providerHealthData } from "../harness/provider-health.js";
import {
  agentProfilesForWorkspace,
  profileFingerprint,
} from "../harness/profiles.js";
import { deviceSystem, getDevice } from "../device/device.js";
import { deviceAccountIdentity } from "../device/device-pairing.js";
import { managedRoots } from "../workspace/personal-agent-settings.js";
import { runningWorker } from "../install/worker-identity.js";
import {
  errorMessage,
  optionValue,
  safeID,
  sizeLabel,
} from "../platform/utils.js";
import {
  isForgottenWorkspaceFolder,
  readRegistry,
  readWorkspace,
  workspaceFilePath,
} from "../workspace/workspaces.js";
import { status } from "../install/service.js";
import { ExecutionStore } from "../candidate-store/execution-storage.js";
import { nativeCli, outdatedNote } from "../harness/native/native-cli.js";
import { serviceState, swapBytes } from "../install/service-health.js";
import { sandboxReady } from "../sandbox/index.js";

export function assetsForWorkspace(
  workspace: WorkspaceProjection,
  workspacePath?: string,
): AssetProjection[] {
  const previewConfigured =
    workspacePath !== undefined &&
    existsSync(resolve(workspacePath, ".foundry", "preview.json"));
  // Each Issue runs in its own git worktree environment, and its evidence is
  // kept beside them; accepted changes merge back into the repository.
  const root = new ExecutionStore().workspaceRoot(workspace.id);
  return [
    {
      id: "asset_local_worktree_pool",
      workspaceId: workspace.id,
      name: "Issue worktrees",
      kind: "worktree_pool",
      status: "available",
      detail: resolve(root, "environments").replace(homedir(), "~"),
    },
    {
      id: "asset_local_artifact_archive",
      workspaceId: workspace.id,
      name: "Evidence store",
      kind: "artifact_archive",
      status: "available",
      detail: resolve(root, "evidence-store").replace(homedir(), "~"),
    },
    {
      id: "asset_local_preview_ports",
      workspaceId: workspace.id,
      name: "Local preview ports",
      kind: "preview_ports",
      status: previewConfigured ? "available" : "missing",
      detail: previewConfigured
        ? ".foundry/preview.json"
        : "add .foundry/preview.json",
    },
  ];
}

export function agentsForWorkspace(
  workspace: WorkspaceProjection,
  device: DeviceProjection,
  workspacePath: string,
  profiles: AgentProfileProjection[] = agentProfilesForWorkspace(
    device,
    workspacePath,
  ),
): AgentProjection[] {
  return profiles.map((profile) => ({
    id: `agent_${safeID(device.id)}_${safeID(workspace.id)}_${profile.id}`,
    workspaceId: workspace.id,
    deviceId: device.id,
    deviceLabel: device.label,
    provider: profile.runtime,
    profileId: profile.id,
    profileFingerprint: profile.fingerprint,
    profileLabel: profile.label,
    connectionType: profile.connectionType,
    status: profile.status,
    authMode: profile.authMode,
    secretStored: profile.secretStored,
    configScope: profile.configScope,
    configLabel: profile.configLabel,
    lastSeenLabel: device.lastSeenLabel,
    statusDetail: profile.statusDetail,
  }));
}

export function workspaceFileID(workspaceID: string, path: string): string {
  return `file_${safeID(workspaceID)}_${safeID(path || "root")}`;
}

export function workspaceFilesForWorkspace(
  workspacePath: string,
  workspaceID: string,
): WorkspaceFileEntry[] {
  const ignored = new Set([".git", "node_modules", "dist", "build"]);
  const entries: WorkspaceFileEntry[] = [];
  const root = resolve(workspacePath);
  if (!existsSync(root)) {
    return entries;
  }

  for (const entry of readdirSync(root, { withFileTypes: true })
    .sort(
      (a, b) =>
        Number(instructionFileNames.has(b.name)) -
          Number(instructionFileNames.has(a.name)) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 120)) {
    if (ignored.has(entry.name)) {
      continue;
    }
    const absolutePath = resolve(root, entry.name);
    let stat;
    try {
      stat = statSync(absolutePath);
    } catch {
      continue;
    }
    const kind = entry.isDirectory() ? "directory" : "file";
    entries.push({
      id: workspaceFileID(workspaceID, entry.name),
      workspaceId: workspaceID,
      path: entry.name,
      name: entry.name,
      kind,
      sizeLabel: kind === "directory" ? "directory" : sizeLabel(stat.size),
      updatedLabel: "local",
      revision: instructionFileRevision(root, entry.name),
    });
  }

  return entries.sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === "file" ? -1 : 1;
    }
    return left.path.localeCompare(right.path);
  });
}

export function doctor(inputPath: string | undefined): void {
  let failed = false;
  const report = (ok: boolean, label: string) => {
    console.log(`${ok ? "OK " : "ERR"} ${label}`);
    if (!ok) failed = true;
  };

  const config = readDaemonConfig();
  console.log("Device");
  report(
    Boolean(config),
    config
      ? `paired with ${config.serverURL}`
      : "not paired; add this device from Foundry → Devices → Add device",
  );
  for (const runtime of ["claude", "codex", "antigravity"] as const) {
    const name =
      runtime === "antigravity"
        ? "Antigravity"
        : runtime === "claude"
          ? "Claude Code"
          : "Codex";
    const cli = nativeCli(runtime);
    if (!cli.installed) {
      console.log(`--  ${name} not installed. Install: ${cli.installCommand}`);
    } else if (cli.outdated) {
      console.log(`WARN ${outdatedNote(runtime, cli)}`);
    } else {
      console.log(`OK  ${name} ${cli.version ?? "(version unknown)"}`);
    }
  }

  const workspacePath = inputPath
    ? resolve(inputPath)
    : existsSync(workspaceFilePath(process.cwd()))
      ? process.cwd()
      : config?.workspacePath;
  if (!workspacePath) {
    process.exitCode = failed ? 1 : 0;
    return;
  }
  if (!existsSync(workspaceFilePath(workspacePath))) {
    report(false, `no Foundry workspace at ${workspacePath}`);
    process.exitCode = 1;
    return;
  }
  const workspace = readWorkspace(workspacePath);
  console.log(`\nWorkspace ${workspace.name}`);
  console.log(`Path: ${workspace.path}`);
  report(true, ".foundry/workspace.json");
  process.exitCode = failed ? 1 : 0;
}

export function providerHealth(args: string[]): void {
  const workspaceInput = optionValue(args, "--workspace");
  const workspacePath = workspaceInput
    ? resolveConnectWorkspace(workspaceInput)
    : undefined;
  const providers = providerHealthData();

  for (const provider of providers) {
    const statusLabel =
      provider.status === "healthy" ? "configured" : provider.status;
    console.log(
      `${provider.provider}: ${statusLabel} (${provider.authMode}, secret ${provider.secretStored})${
        provider.statusDetail ? ` - ${provider.statusDetail}` : ""
      }`,
    );
  }
}

export function resolveConnectWorkspace(inputPath: string | undefined): string {
  if (inputPath) {
    return resolve(inputPath);
  }
  const cwd = process.cwd();
  if (existsSync(workspaceFilePath(cwd))) {
    return cwd;
  }
  const first = readRegistry()[0];
  if (first) {
    return first.path;
  }
  throw new Error(
    "No workspace passed and no local Foundry workspace is registered.",
  );
}

/** What the server answers a chat sync: the chats it never keeps, if any. */
interface SyncedChats {
  refused?: string[];
}

const summaryBatchSize = 20;

async function fullChatsForUpload(
  input: NativeChatScanInput,
  scan: NativeChatScanResult,
  ids: readonly string[],
): Promise<ChatThread[]> {
  if (ids.length === 0) return [];
  if (scan.scanId) {
    try {
      return await nativeChatsFromThread(input, scan.scanId, ids);
    } catch (error) {
      console.warn(
        `Native chat detail worker failed (${errorMessage(error)}); reading on the daemon thread`,
      );
    }
  }
  const wanted = new Set(ids);
  return (
    await nativeChatSnapshotForWorkspace(
      input.workspace,
      input.profiles,
      input.limit,
      new Set(input.includeIds),
      undefined,
      new Set(input.summaryOnlyIds),
    )
  ).chats.filter((chat) => wanted.has(chat.id));
}

/**
 * A connection's comparisons of the upload record with the server's chats
 * (reconcileWithServer): at most once per workspace, and not before dueAt
 * (epoch ms), so the workers that reconnect together when the server
 * restarts do not all read its digests at once.
 */
export interface ConnectionChatComparison {
  /** Workspace ids compared on this connection. */
  compared: Set<string>;
  dueAt: number;
}

/** A connection's comparisons, due after delayMs: 1–4 minutes at random. */
export function connectionChatComparison(
  delayMs = 60_000 + Math.random() * 180_000,
): ConnectionChatComparison {
  return { compared: new Set(), dueAt: Date.now() + delayMs };
}

/**
 * Sends a workspace's native chats that changed since this worker uploaded
 * them. With a connection, its first sync once the comparison is due
 * compares the upload record with the server's chats, as a server that
 * restarted or rolled back may hold other data than this worker sent;
 * without a record it compares at once, so chats the server already holds
 * are not sent again. Without a connection, the record is compared once per
 * process.
 */
export async function syncNativeChats(
  serverURL: string,
  workspacePath: string,
  historicalChatIds?: readonly string[],
  connection?: ConnectionChatComparison,
): Promise<number> {
  const device = getDevice();
  const workspace = workspaceProjectionForPath(workspacePath, device);
  const profiles = agentProfilesForWorkspace(
    device,
    workspacePath,
    providerHealthData(),
  );
  // Backfills must target existing records, not discover extra list entries.
  const historyIds = historicalChatIds ? new Set(historicalChatIds) : undefined;
  const uploads = chatUploads(serverURL, workspace.id);
  const scanInput: NativeChatScanInput = {
    workspace,
    profiles,
    limit: historyIds ? Number.POSITIVE_INFINITY : 60,
    includeIds: [...uploads.nativeArchiveStates]
      .filter(([, archived]) => archived)
      .map(([id]) => id),
    // The server never keeps these: only their archive state is sent, so
    // their transcripts are not read.
    summaryOnlyIds: [...uploads.refused],
  };
  const scan = await scanNativeChatsForDaemon(scanInput);
  const candidates = scan.chats;
  const fingerprints = new Map(scan.fingerprints);
  const transcriptMessages = new Map(scan.transcriptMessages);
  // What was uploaded (by fingerprint), and the chats the server never
  // keeps (deleted, or a Foundry session owns them: its native chat changes
  // all the time it runs), are kept across restarts in the state root.
  const { uploaded, refused } = uploads;
  const compare = connection
    ? !connection.compared.has(workspace.id) &&
      (!uploads.recorded || Date.now() >= connection.dueAt)
    : !uploads.reconciled;
  if (compare) {
    // Marked before it runs: a comparison that fails waits for the next
    // connection, it is never retried in a loop.
    connection?.compared.add(workspace.id);
    await reconcileWithServer(
      serverURL,
      workspace.id,
      uploads,
      candidates,
      transcriptMessages,
      fingerprints,
    );
    uploads.save();
  }
  const remember = (
    answer: SyncedChats | undefined,
    sent: readonly ChatThread[] = [],
  ) => {
    let changed = false;
    for (const id of answer?.refused ?? []) {
      if (!refused.has(id)) changed = true;
      refused.add(id);
    }
    for (const chat of sent)
      if (
        refused.has(chat.id) &&
        uploads.nativeArchiveStates.get(chat.id) !== Boolean(chat.archived)
      ) {
        uploads.nativeArchiveStates.set(chat.id, Boolean(chat.archived));
        changed = true;
      }
    if (changed) uploads.save();
  };
  // Owned/deleted chats need no transcript uploads, but their native archive state
  // still changes outside Foundry. Send only a summary on state changes,
  // keeping the refusal itself intact.
  const archiveChanges = candidates.filter(
    (chat) =>
      refused.has(chat.id) &&
      uploads.nativeArchiveStates.get(chat.id) !== Boolean(chat.archived),
  );
  for (
    let offset = 0;
    offset < archiveChanges.length;
    offset += summaryBatchSize
  ) {
    const batch = archiveChanges.slice(offset, offset + summaryBatchSize);
    remember(
      await postJSON<SyncedChats>(serverURL, "/api/daemon/chats/sync", {
        workspaceId: workspace.id,
        chats: batch.map((chat) => ({
          ...chat,
          transcript: undefined,
          recentMessages: undefined,
          handoffContext: undefined,
        })),
      }),
      batch,
    );
  }
  // A chat carries content only (its time is its last activity, never a
  // label), so a chat nobody touched is never uploaded again.
  const chats = candidates
    .filter((chat) => !refused.has(chat.id))
    .filter((chat) =>
      historyIds
        ? historyIds.has(chat.id)
        : uploaded.get(chat.id) !== fingerprints.get(chat.id),
    );
  // Chats this worker has not sent yet go up first as summaries, a batch per
  // request, so the whole list appears at once; the server keeps any
  // transcript it already holds for an unchanged answer.
  const unseen = chats.filter((chat) => !uploaded.has(chat.id));
  for (let offset = 0; offset < unseen.length; offset += summaryBatchSize) {
    const batch = unseen.slice(offset, offset + summaryBatchSize);
    remember(
      await postJSON<SyncedChats>(serverURL, "/api/daemon/chats/sync", {
        workspaceId: workspace.id,
        chats: batch.map((chat) => ({ ...chat, transcript: undefined })),
      }),
      batch,
    );
  }
  // Full detail includes typed transcripts: one chat per request so a long
  // history cannot exceed the HTTP request size limit.
  const details = new Map(
    (
      await fullChatsForUpload(
        scanInput,
        scan,
        chats.map((chat) => chat.id),
      )
    ).map((chat) => [chat.id, chat]),
  );
  for (const summary of chats) {
    const chat = details.get(summary.id);
    if (!chat) {
      console.warn(
        `Native chat ${summary.id} changed while syncing; it will be retried`,
      );
      continue;
    }
    if (refused.has(chat.id)) continue;
    remember(
      await postJSON<SyncedChats>(serverURL, "/api/daemon/chats/sync", {
        workspaceId: workspace.id,
        chats: [chat],
      }),
      [chat],
    );
    rememberUpload(uploads, chat, fingerprints.get(chat.id));
    uploads.save();
  }
  return chats.length;
}

/**
 * Native chats the server still shows as running get checked again, even when
 * they are older than the recent sessions a sync covers: a turn that was cut
 * off long ago would otherwise stay "running" there for good.
 */
export async function recheckRunningNativeChats(
  serverURL: string,
  workspacePath: string,
  connection?: ConnectionChatComparison,
): Promise<number> {
  const workspace = workspaceProjectionForPath(workspacePath, getDevice());
  const { chatIds } = await getJSON<{ chatIds?: string[] }>(
    serverURL,
    `/api/daemon/chats/running?workspaceId=${encodeURIComponent(workspace.id)}`,
  );
  return chatIds?.length
    ? syncNativeChats(serverURL, workspacePath, chatIds, connection)
    : 0;
}

/**
 * What this worker can run only while its device allows it: verifiers and
 * read-only workspace sessions need the read-only sandbox (bubblewrap on
 * Linux). The server sends them only to a worker that declares it.
 */
export function availableDaemonCapabilities(): string[] {
  // native_sign_in: Model providers may sign a runtime in through this worker.
  // cloudflare_gateway_v2: the session's Cloudflare forwarder passes every
  // method to the server, which alone decides (v1 forwarded only GET and
  // refused the rest on the device).
  return [
    // read_only_workspace_sessions: a session with workspaceAccess "read"
    // runs in the verifier's sandbox, so it needs the same.
    ...(sandboxReady("readonly_agent")
      ? [
          "verification_sessions",
          "read_only_workspace_sessions",
          "read_only_assistant_item_sessions",
        ]
      : []),
    // private_sessions: a person's private chat runs in the same sandbox
    // with all its state in its private directory; Foundry has no such
    // sandbox on Windows.
    ...(sandboxReady("readonly_agent") && process.platform !== "win32"
      ? ["private_sessions"]
      : []),
    // session_purge: removes a deleted private chat's files. A worker whose
    // sandbox stopped working still removes the chats it ran before.
    "session_purge",
    // antigravity_fork: a forked Antigravity chat starts from agy's own copy
    // of the source conversation (session/fork).
    "antigravity_fork",
    // workspace_file_write: write_file replaces one text file in a
    // workspace (the person's edits of a channel workspace's AGENTS.md).
    "workspace_file_write",
    // workspace_file_manage: manage_file renames or deletes one file of a
    // workspace (the assistant's workspace files, DEV-223).
    "workspace_skill_checkout",
    "issue_skill_checkout",
    "workspace_file_manage",
    // assistant_instructions_block: the assistant's AGENTS.md arrives as
    // Foundry's managed block only; the rest of the file stays the person's.
    "assistant_instructions_block",
    // assistant_computer_files: the assistant's run files carry one file per
    // computer under .foundry/computers/ (DEV-338); without it Foundry does
    // not send them to this worker.
    "assistant_computer_files",
    "native_sign_in",
    ...(process.platform === "win32" && process.arch === "x64"
      ? [windowsWindowAccessCapability]
      : []),
    "cloudflare_gateway_v2",
    // profile_check: the worker checks a server profile it is handed
    // (check_agent_profile).
    "profile_check",
    // bundle_rollout_v1: install_tool stages, activates and removes tool
    // versions, check_tool checks one, and run_session's toolPins give each
    // session its own tool folder (docs/skills.md, Bundle 版本).
    "bundle_rollout_v1",
    // dispatch_retry: a retried Foundry input gets a fresh native execution
    // identity instead of being suppressed by its earlier completion marker.
    "dispatch_retry",
    // shared_leases: resource operations run each lease in its own
    // provider session, side by side; resource_reset ends one lease
    // (leaseOnly) and shared operate requests do not fence the others.
    "shared_leases",
    // worker_proxy_settings: set_worker_proxy saves or clears the Worker's
    // proxy for its owner (the device page's proxy warning, DEV-217).
    "worker_proxy_settings",
    // provider_proxy_settings: set_provider_proxy saves or clears a per-provider
    // outbound proxy on this device (provider-proxies.json).
    "provider_proxy_settings",
  ];
}

/**
 * A hello that names every workspace the daemon serves: the server marks the
 * device's other workspaces unavailable on it. Those it still has but whose
 * folder is gone are named apart.
 */
export function withServedWorkspaces<T extends object>(
  registration: T,
  served: ReadonlyArray<{ workspace: { id: string } }>,
  missingWorkspaceIds: readonly string[] = [],
): T & { servedWorkspaceIds: string[]; missingWorkspaceIds: string[] } {
  return {
    ...registration,
    servedWorkspaceIds: served.map((item) => item.workspace.id),
    missingWorkspaceIds: [...missingWorkspaceIds],
  };
}

export function daemonRegistration(workspacePath: string): {
  capabilities: string[];
  assets: AssetProjection[];
  agentProfiles: AgentProfileProjection[];
  agents: AgentProjection[];
  chats: ChatThread[];
  device: DeviceProjection;
  providerHealth: ProviderHealth[];
  workspace: WorkspaceProjection;
  workspaceFiles: WorkspaceFileEntry[];
  /** The system account and machine, as hashes (device-pairing.ts). */
  identity: ReturnType<typeof deviceAccountIdentity>;
} {
  const device = getDevice();
  const workspaceProjection = workspaceProjectionForPath(workspacePath, device);
  const providerHealth = providerHealthData();
  const agentProfiles = agentProfilesForWorkspace(device, workspacePath);

  return {
    capabilities: availableDaemonCapabilities(),
    assets: assetsForWorkspace(workspaceProjection, workspacePath),
    agentProfiles,
    agents: agentsForWorkspace(
      workspaceProjection,
      device,
      workspacePath,
      agentProfiles,
    ),
    chats: [],
    device: {
      ...device,
      worker: runningWorker(),
      system: {
        ...deviceSystem(),
        swapBytes: swapBytes(),
        service: serviceState(),
      },
      managedRoots: managedRoots(),
      connectors: extensionConnectorDescriptors(),
      providerProxies: reportedProviderProxies(),
    },
    providerHealth,
    workspace: workspaceProjection,
    workspaceFiles: workspaceFilesForWorkspace(
      workspacePath,
      workspaceProjection.id,
    ),
    identity: deviceAccountIdentity(),
  };
}

/**
 * What a worker with no workspace yet reports: the device itself, its agents'
 * runtimes and profiles. Its workspaces come later, as the person adds them.
 */
export function daemonDeviceRegistration(): Omit<
  ReturnType<typeof daemonRegistration>,
  "workspace"
> {
  const device = getDevice();
  return {
    capabilities: availableDaemonCapabilities(),
    assets: [],
    agentProfiles: agentProfilesForWorkspace(device, ""),
    agents: [],
    chats: [],
    device: {
      ...device,
      worker: runningWorker(),
      system: {
        ...deviceSystem(),
        swapBytes: swapBytes(),
        service: serviceState(),
      },
      managedRoots: managedRoots(),
      connectors: extensionConnectorDescriptors(),
      providerProxies: reportedProviderProxies(),
    },
    providerHealth: providerHealthData(),
    workspaceFiles: [],
    identity: deviceAccountIdentity(),
  };
}

export function serverURLFromArgs(args: string[]): string {
  return optionValue(
    args,
    "--server",
    process.env.FOUNDRY_SERVER_URL ??
      readDaemonConfig()?.serverURL ??
      "http://127.0.0.1:31982",
  )!;
}

/**
 * The workspace a daemon starts with, or "" for a device that has none yet:
 * it connects anyway and gets its workspaces as the person adds them. Only a
 * workspace named on the command line or recorded for this daemon counts;
 * the folder it happens to be started from never does, and neither does one
 * the person removed (a service installed with it still names it).
 */
export function daemonWorkspacePath(args: string[]): string {
  const path = optionValue(
    args,
    "--workspace",
    readDaemonConfig()?.workspacePath,
  );
  return path && !isForgottenWorkspaceFolder(path) ? resolve(path) : "";
}

/**
 * The workspace setup or pairing registers: only one passed with
 * `--workspace`. Installing from inside a folder that is a Foundry workspace
 * (a Foundry checkout, say) must not make it the device's workspace.
 */
export function explicitWorkspacePath(args: string[]): string {
  const path = optionValue(args, "--workspace");
  return path ? resolve(path) : "";
}

export function workspacePathFromArgs(args: string[]): string {
  return resolveConnectWorkspace(
    optionValue(args, "--workspace", readDaemonConfig()?.workspacePath),
  );
}

export function workspaceProjectionForPath(
  workspacePath: string,
  device: DeviceProjection,
): WorkspaceProjection {
  const workspace = readWorkspace(workspacePath);
  return {
    id: workspace.id,
    name: workspace.name,
    localPath: workspace.path,
    baseline: workspace.baseline,
    contextSummary: "",
    acceptedCount: 0,
    resolvedCount: 0,
    deviceId: device.id,
    deviceLabel: device.label,
  };
}
