import {
  describeProxy,
  onServerRouteChange,
  resolveServerProxy,
  serverWebSocketAgent,
  watchWorkerProxy,
} from "../platform/server-link/server-proxy.js";
import { extensionsRevision } from "../connectors/index.js";
import { nativeLoginRevision } from "../harness/native/native-login.js";
import { resolve } from "node:path";
import WebSocket from "ws";
import type { RawData } from "ws";
import {
  daemonMessageTypes,
  parseProtocolEnvelopeJSON,
  type DeviceRuntimeState,
  type ProtocolEnvelope,
} from "@bd777/foundry-protocol";
import { BackgroundOutputFollowers } from "../session/tasks/background-output-follow.js";
import {
  ConnectionRecorder,
  describeConnectionReport,
  watchServerSilence,
  withConnectionReports,
} from "../platform/server-link/connection-reports.js";
import { noteServerContact } from "../platform/server-link/server-contact.js";
import { readAgentRuntimeSettings } from "../device/device.js";
import { adaptiveConcurrencyFloor } from "../device/device.js";
import { executionHostClient } from "../execution-host/fleet.js";
import { isDeviceRemovedSignal } from "../device/device-removal.js";
import { recordActivity } from "./diagnostics.js";
import { meterSocket } from "../platform/server-link/send-meter.js";
import { stopAllEvidenceHTTPServices } from "../issue/evidence/evidence-http-service.js";
import {
  coalescedIssueEnvironmentChanges,
  onIssueEnvironmentChange,
} from "../candidate-store/issue-environment-changes.js";
import { refreshOfficialSkills } from "../harness/official-skills.js";
import {
  configuredAgentProfiles,
  deviceProfileRevision,
} from "../harness/profiles.js";
import { providerHealthData } from "../harness/provider-health.js";
import {
  closeAllActiveRuntimes,
  sessionsWithNativeWork,
} from "../session/runner/active-runtimes.js";
import { daemonRequestHeaders } from "../transport/server-http.js";
import {
  clearOutOfBandSessionEventSink,
  setOutOfBandSessionEventSink,
  type SessionExecutionRegistry,
} from "../session/session-state.js";
import {
  beginActivity,
  duringActivity,
  withStalls,
} from "../platform/stall-monitor.js";
import type { ConcurrentTaskScheduler } from "../platform/task-scheduler.js";
import {
  sendWebSocket,
  trySendWebSocket,
  webSocketURL,
  type ReliableSessionTransport,
  type SessionOutboxStats,
} from "../transport/transport.js";
import { errorMessage, safeID } from "../platform/utils.js";
import { workspaceFolderPresent } from "../workspace/workspace-registration.js";
import {
  availableDaemonCapabilities,
  connectionChatComparison,
  recheckRunningNativeChats,
  syncNativeChats,
  withServedWorkspaces,
  type ConnectionChatComparison,
} from "./workspace-ops.js";
import {
  logTime,
  socketClosed,
  socketOpened,
  type ConnectionState,
  type DaemonContext,
  type SessionOutcome,
} from "./context.js";
import type { DaemonDispatch } from "./dispatch.js";
import { ExecutionCore } from "./execution-core.js";
import { stopServingResources } from "./handlers/resources.js";
import { runDiskRetention } from "../maintenance/disk-retention.js";
import { outOfBandEventSink } from "./session-execution.js";
import {
  noteMissingFolder,
  WorkspaceRoster,
  type WorkspaceRegistration,
} from "./workspace-roster.js";

const nativeChatSyncIntervalMs = 10000;

const providerCheckIntervalMs = 10 * 60 * 1000;
// Leftovers nothing reads any more (maintenance/disk-retention.ts): first
// soon after connecting, so a worker restarted often still gets to it.
const diskRetentionFirstMs = 10 * 60 * 1000;
const diskRetentionIntervalMs = 60 * 60 * 1000;

/** How often the worker tells the server it is there (see the heartbeat). */
const heartbeatIntervalMs = Number(
  process.env.FOUNDRY_HEARTBEAT_INTERVAL_MS || 25_000,
);

/** How often the socket and outbox are looked at for the connection report. */
const sendSampleMs = 1000;

/** Longest a closing connection waits for the server to take the outbox. */
const outboxSettleMs = 10_000;

/**
 * permessage-deflate for what the worker sends: registrations, scans and
 * session events are JSON that shrinks several times, and the uplink can be
 * slow and lossy. Messages under the threshold go as they are. No context
 * is kept between messages (the Go server supports no other mode), so the
 * connection holds one deflate and one inflate stream at most; zlib's
 * default window and memory level bound them to a few hundred KB. A server
 * that does not negotiate it gets plain frames.
 */
const perMessageDeflate = {
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  threshold: 1024,
};

/** Longest the server may stay silent; it pings every 30s. */
const serverSilenceMs = Number(process.env.FOUNDRY_SERVER_SILENCE_MS || 75_000);

export interface ControlConnectionOptions {
  taskScheduler: ConcurrentTaskScheduler;
  idleTimeoutMs: number;
  once: boolean;
  sessionExecutions: SessionExecutionRegistry;
  sessionTransport: ReliableSessionTransport;
  serverURL: string;
  workspacePath: string;
}

/**
 * What each heartbeat says: how far behind the session outbox is, and the
 * sessions this daemon process runs, as its registration does. A session
 * waiting on a long tool call or background task sends no events; the
 * server keeps it running for as long as the heartbeat claims it, and fails
 * it as stale only once no heartbeat has claimed it for a while (the worker
 * stopped, or a restarted worker does not run it).
 */
export function daemonHeartbeat(
  options: Pick<
    ControlConnectionOptions,
    "sessionExecutions" | "sessionTransport"
  > &
    Partial<Pick<ControlConnectionOptions, "taskScheduler">>,
): {
  outbox: SessionOutboxStats;
  activeSessionIds: string[];
  nativeWorkSessionIds?: string[];
  runtimeState?: DeviceRuntimeState;
} {
  // Sessions whose agents work on their own past their turn, in the
  // execution host or (without one) this process: the server keeps their
  // connector grants live while it hears this (DEV-155).
  const nativeWork = [
    ...new Set([
      ...options.sessionExecutions.nativeWorkSessionIds(),
      ...sessionsWithNativeWork(),
    ]),
  ].sort();
  const runtimeState =
    executionHostClient()?.runtimeState() ??
    options.taskScheduler?.currentRuntimeState();
  return {
    outbox: options.sessionTransport.outboxStats(),
    activeSessionIds: options.sessionExecutions.activeSessionIds(),
    ...(nativeWork.length ? { nativeWorkSessionIds: nativeWork } : {}),
    ...(runtimeState ? { runtimeState } : {}),
  };
}

/**
 * One control socket from connect to close; resolves with how it ended. The
 * messages that arrive on it are answered by `dispatch`.
 */
export function runControlConnection(
  options: ControlConnectionOptions,
  dispatch: DaemonDispatch,
): Promise<SessionOutcome> {
  return new Promise<SessionOutcome>((resolveSession, rejectSession) => {
    new ControlConnection(options, dispatch, resolveSession, rejectSession);
  });
}

/** Folders that are there, as registrations; one that cannot be read is skipped. */
function presentRegistrations(
  roster: WorkspaceRoster,
): WorkspaceRegistration[] {
  return roster
    .knownPaths()
    .filter((workspacePath) => {
      if (workspaceFolderPresent(workspacePath)) return true;
      noteMissingFolder(workspacePath);
      return false;
    })
    .map((workspacePath) => {
      try {
        return roster.registration(workspacePath);
      } catch (error) {
        const message = errorMessage(error);
        console.error(`Skipping workspace ${workspacePath}: ${message}`);
        return undefined;
      }
    })
    .filter(
      (registration): registration is WorkspaceRegistration =>
        registration !== undefined,
    );
}

/**
 * A workspace's native chats; once on a connection the upload record is
 * compared with the server's chats (see syncNativeChats), and the first
 * time its running ones are rechecked as well (see
 * recheckRunningNativeChats).
 */
async function syncWorkspaceNativeChats(
  serverURL: string,
  workspacePath: string,
  runningChatsRechecked: Set<string>,
  chatComparison: ConnectionChatComparison,
): Promise<void> {
  try {
    await duringActivity("native chat sync", () =>
      syncNativeChats(serverURL, workspacePath, undefined, chatComparison),
    );
    if (!runningChatsRechecked.has(workspacePath)) {
      runningChatsRechecked.add(workspacePath);
      await recheckRunningNativeChats(
        serverURL,
        workspacePath,
        chatComparison,
      ).catch((error: unknown) =>
        console.error(
          `Rechecking running native chats failed for ${workspacePath}: ${errorMessage(error)}`,
        ),
      );
    }
  } catch (error) {
    const message = errorMessage(error);
    console.error(`Native chat sync failed for ${workspacePath}: ${message}`);
  }
}

class ControlConnection {
  private readonly socket: WebSocket;
  private readonly connection: ConnectionRecorder;
  private readonly stopSilenceWatch: () => void;
  private readonly roster: WorkspaceRoster;
  private readonly outputFollowers: BackgroundOutputFollowers;
  private readonly outOfBandSink: ReturnType<typeof outOfBandEventSink>;
  private readonly state: ConnectionState = {
    registered: false,
    refused: false,
    acceptedRun: false,
  };
  private readonly ctx: DaemonContext;
  private finished = false;
  private announcedIssueSlots = 1;
  private announcedCapabilities = "";
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private sendSampleTimer: NodeJS.Timeout | undefined;
  private workspaceRoundTimer: NodeJS.Timeout | undefined;
  private providerCheckTimer: NodeJS.Timeout | undefined;
  private diskRetentionTimer: NodeJS.Timeout | undefined;
  private announcedProfileRevision = "";
  private nativeChatSyncPromise: Promise<void> | undefined;
  // Once per connection and workspace (see recheckRunningNativeChats).
  private readonly runningChatsRechecked = new Set<string>();
  // Once per connection and workspace, 1–4 minutes after it starts; the
  // workspace rounds run it once due (see syncNativeChats).
  private readonly chatComparison = connectionChatComparison();
  private stopEnvironmentChanges: (() => void) | undefined;

  constructor(
    private readonly options: ControlConnectionOptions,
    private readonly dispatch: DaemonDispatch,
    private readonly resolveSession: (outcome: SessionOutcome) => void,
    private readonly rejectSession: (error: unknown) => void,
  ) {
    const proxy = resolveServerProxy(options.serverURL).url;
    this.connection = new ConnectionRecorder(proxy ? describeProxy(proxy) : "");
    const socket = new WebSocket(webSocketURL(options.serverURL), {
      headers: daemonRequestHeaders(false),
      agent: serverWebSocketAgent(options.serverURL),
      maxPayload: 2 * 1024 * 1024,
      handshakeTimeout: 30_000,
      perMessageDeflate,
    });
    this.socket = socket;
    const reconnect = (reason: string): void => {
      this.connection.workerGaveUp();
      if (socket.readyState !== WebSocket.OPEN) {
        socket.terminate();
        return;
      }
      socket.close(1000, reason);
      const timeout = setTimeout(() => socket.terminate(), 1000);
      timeout.unref();
      socket.once("close", () => clearTimeout(timeout));
    };
    const stopProxyWatch = watchWorkerProxy((change) => {
      console.error(
        `${logTime()} Worker proxy configuration changed (${change}); reconnecting.`,
      );
      reconnect("Worker proxy configuration changed");
    });
    socket.once("close", stopProxyWatch);
    // Back to the configured proxy once it works again (server-route.ts).
    const stopRouteWatch = onServerRouteChange(() =>
      reconnect("Worker route to the server changed"),
    );
    socket.once("close", stopRouteWatch);
    socketOpened(socket);
    socket.on("upgrade", (response) =>
      this.connection.countBytes(response.socket),
    );
    // Without a single byte from the server for this long the socket is
    // ended and the loop reconnects; otherwise a connection dropped on the
    // way leaves the device offline while it thinks it is connected.
    this.stopSilenceWatch = watchServerSilence(socket, serverSilenceMs, () => {
      console.error(
        `${logTime()} Nothing from the server for ${serverSilenceMs / 1000}s; reconnecting.`,
      );
      this.connection.workerGaveUp();
      socket.terminate();
    });
    meterSocket(socket, this.connection.sends);
    socket.on("open", () => {
      noteServerContact();
      this.connection.sends.opened();
      if (socket.extensions.includes("permessage-deflate"))
        this.connection.compressing();
      this.startHeartbeat();
      this.sendSampleTimer = setInterval(
        () =>
          this.connection.sends.sample(
            socket.bufferedAmount,
            options.sessionTransport.queuedCount(),
          ),
        sendSampleMs,
      );
      this.sendSampleTimer.unref();
    });
    socket.on("ping", () => {
      noteServerContact();
      this.connection.serverPing();
    });
    socket.on("pong", () => noteServerContact());
    socket.on("message", () => {
      noteServerContact();
      this.connection.serverData();
    });
    this.roster = new WorkspaceRoster(
      socket,
      options.workspacePath,
      options.sessionExecutions,
    );
    // Background task logs read while they grow (see background-output-follow).
    this.outputFollowers = new BackgroundOutputFollowers({
      notify: (sessionId, taskId) =>
        trySendWebSocket(
          socket,
          daemonMessageTypes.backgroundTaskOutputChanged,
          { sessionId, taskId },
        ),
    });
    this.outOfBandSink = outOfBandEventSink(options.sessionTransport);
    this.ctx = this.context();
    socket.on("open", () => this.hello());
    socket.on("message", (data: RawData) => this.dispatchMessage(data));
    socket.on("close", (code?: number, reason?: Buffer) =>
      this.closed(code, reason),
    );
    socket.on("error", (error: Error) => {
      const safeError = proxy
        ? new Error(
            `Foundry server WebSocket via proxy ${describeProxy(proxy)} failed. Check proxy authentication and reachability.`,
          )
        : error;
      this.connection.socketError(safeError);
      if (!this.finished) {
        this.rejectSession(safeError);
      }
    });
  }

  /** The connection as the handlers of its messages see it. */
  private context(): DaemonContext {
    const { options } = this;
    return {
      socket: this.socket,
      serverURL: options.serverURL,
      workspacePath: options.workspacePath,
      once: options.once,
      idleTimeoutMs: options.idleTimeoutMs,
      taskScheduler: options.taskScheduler,
      sessionExecutions: options.sessionExecutions,
      sessionTransport: options.sessionTransport,
      executions: new ExecutionCore({
        serverURL: options.serverURL,
        transport: options.sessionTransport,
        scheduler: options.taskScheduler,
        claims: options.sessionExecutions,
        // A --once worker runs one input and exits.
        asksForIssues: !options.once,
        settled: options.once ? () => this.finish("exit") : undefined,
        failed: (error) =>
          console.error(`Session settling failed: ${errorMessage(error)}`),
      }),
      roster: this.roster,
      outputFollowers: this.outputFollowers,
      state: this.state,
      finish: (outcome) => this.finish(outcome),
      announceAdditionalIssueCapacity: () =>
        this.announceAdditionalIssueCapacity(),
      checkProvidersAndReport: () => this.checkProvidersAndReport(),
      tellEnvironmentChanges: () => this.tellEnvironmentChanges(),
      routeOutOfBandEvents: () =>
        setOutOfBandSessionEventSink(this.outOfBandSink),
      heartbeat: () =>
        trySendWebSocket(
          this.socket,
          daemonMessageTypes.heartbeat,
          daemonHeartbeat(this.options),
        ),
    };
  }

  // A heartbeat message every 25s, so the server hears from an idle worker
  // in an ordinary message as well as in pongs. (linux-dev's drops every
  // ~71s were not lost pongs: the server's read deadline moved only per
  // whole message, and a large upload on a slow link outlasted it while
  // the pongs queued behind it. The server now counts any bytes.)
  // It carries how far behind the session outbox is (see
  // ReliableSessionTransport) and the sessions this process runs (see
  // daemonHeartbeat).
  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      const capabilities = availableDaemonCapabilities().join("\n");
      const profiles = deviceReportRevision();
      if (
        capabilities !== this.announcedCapabilities ||
        profiles !== this.announcedProfileRevision
      ) {
        this.announcedCapabilities = capabilities;
        this.announcedProfileRevision = profiles;
        this.reportDevice();
      }
      trySendWebSocket(
        this.socket,
        daemonMessageTypes.heartbeat,
        daemonHeartbeat(this.options),
      );
    }, heartbeatIntervalMs);
  }

  /**
   * The hello lists every workspace this daemon serves; the rest follow as
   * workspace_ready, and the server marks the device's others unavailable.
   * A device with no workspace yet connects as itself; the person adds
   * workspaces from the Workspaces page.
   */
  private hello(): void {
    const { socket, roster, options } = this;
    this.announcedCapabilities = availableDaemonCapabilities().join("\n");
    this.announcedProfileRevision = deviceReportRevision();
    const endRegistration = beginActivity("registration");
    const registrations = presentRegistrations(roster);
    const primary =
      registrations.find(
        (item) =>
          options.workspacePath &&
          item.workspace.localPath === resolve(options.workspacePath),
      ) ?? registrations[0];
    endRegistration();
    // Workspaces the device keeps whose folder is gone: named in the hello
    // apart from the served ones, and refused clearly until located.
    const reportedFolders = roster.helloFolders(registrations);
    for (const item of registrations) {
      roster.register(item);
    }
    const registration = primary ?? roster.deviceRegistration();
    console.log(
      primary
        ? `${logTime()} Connected daemon ${primary.device.label} to ${options.serverURL} for ${primary.workspace.name}`
        : `${logTime()} Connected daemon ${registration.device.label} to ${options.serverURL} (no workspace yet)`,
    );
    roster.sendRegistration(
      daemonMessageTypes.hello,
      withServedWorkspaces(
        withStalls(withConnectionReports(registration)),
        registrations,
        reportedFolders.missingWorkspaceIds,
      ),
      `hello_${Date.now()}`,
    );
    for (const item of registrations) {
      if (item.workspace.id === primary?.workspace.id) {
        continue;
      }
      roster.sendRegistration(
        daemonMessageTypes.workspaceReady,
        item,
        `workspace_ready_${safeID(item.workspace.id)}`,
      );
    }
    // Without a workspace, a folder that comes back is served from the next
    // round on.
    if (primary) this.syncKnownNativeChats();
    this.workspaceRoundTimer = setInterval(
      () => this.workspaceRound(),
      nativeChatSyncIntervalMs,
    );
    this.checkProvidersAndReport();
    this.providerCheckTimer = setInterval(
      () => this.checkProvidersAndReport(),
      providerCheckIntervalMs,
    );
    this.scheduleDiskRetention(diskRetentionFirstMs);
  }

  // Every round: folders gone or back, then the native chats of those there.
  private workspaceRound(): void {
    this.roster.checkFolders();
    this.roster.checkContextFiles();
    this.syncKnownNativeChats();
  }

  private syncKnownNativeChats(): void {
    if (this.nativeChatSyncPromise) {
      return;
    }
    const syncStarted = Date.now();
    let syncedWorkspaces = 0;
    this.nativeChatSyncPromise = Promise.all(
      this.roster
        .knownPaths()
        .filter((workspacePath) => {
          if (workspaceFolderPresent(workspacePath)) return true;
          // A registered folder that is gone has nothing to sync; it is
          // logged once (see WorkspaceRoster.checkFolders).
          noteMissingFolder(workspacePath);
          return false;
        })
        .map((workspacePath) => {
          syncedWorkspaces += 1;
          return syncWorkspaceNativeChats(
            this.options.serverURL,
            workspacePath,
            this.runningChatsRechecked,
            this.chatComparison,
          );
        }),
    )
      .then(() => {
        recordActivity("nativeChatSync", syncStarted, {
          count: syncedWorkspaces,
        });
      })
      .finally(() => {
        this.nativeChatSyncPromise = undefined;
      });
  }

  private scheduleDiskRetention(delayMs: number): void {
    if (this.finished) return;
    this.diskRetentionTimer = setTimeout(() => {
      const executions = this.options.sessionExecutions;
      void runDiskRetention({
        workspaceFolders: this.roster.folders(),
        activeSessionIds: new Set([
          ...executions.activeSessionIds(),
          ...executions.nativeWorkSessionIds(),
        ]),
      })
        .then((report) => {
          if (report.files)
            console.log(
              `${logTime()} Removed ${report.files} SDK log(s) (${Math.round(report.bytes / 1048576)} MB) of ${report.sessions} session(s) without input for two weeks.`,
            );
        })
        .finally(() => this.scheduleDiskRetention(diskRetentionIntervalMs));
    }, delayMs);
    this.diskRetentionTimer.unref();
  }

  private checkProvidersAndReport(): void {
    // The agents' own skills, read once per installed version: this also
    // catches a program installed or updated outside Foundry.
    void duringActivity("official skills", () => refreshOfficialSkills()).then(
      (changed) => {
        if (changed) this.reportDevice();
      },
    );
    // Never spend provider credentials on automatic inference health probes.
  }

  // The device's profiles, provider health or runtimes changed.
  private reportDevice(): void {
    if (this.finished || this.socket.readyState !== WebSocket.OPEN) return;
    const end = beginActivity("registration");
    try {
      this.roster.reportDevice();
    } finally {
      end();
    }
  }

  private announceAdditionalIssueCapacity(): void {
    const settings = readAgentRuntimeSettings();
    const maxConcurrentTasks =
      settings.mode === "forced"
        ? (settings.forcedLimit ?? 1)
        : adaptiveConcurrencyFloor(settings.hardware?.cpus);
    while (this.announcedIssueSlots < maxConcurrentTasks) {
      this.announcedIssueSlots += 1;
      sendWebSocket(this.socket, daemonMessageTypes.readyForIssue);
    }
  }

  // Issue environment changes go to the server once it reads a status.
  private tellEnvironmentChanges(): void {
    if (this.stopEnvironmentChanges) return;
    const coalesced = coalescedIssueEnvironmentChanges((change) =>
      trySendWebSocket(
        this.socket,
        daemonMessageTypes.issueEnvironmentChanged,
        change,
      ),
    );
    const unsubscribe = onIssueEnvironmentChange(coalesced.listener);
    this.stopEnvironmentChanges = () => {
      unsubscribe();
      coalesced.close();
    };
  }

  private async dispatchMessage(data: RawData): Promise<void> {
    let envelope: ProtocolEnvelope;
    try {
      envelope = parseProtocolEnvelopeJSON(data.toString("utf8"));
    } catch (error) {
      const message = errorMessage(error);
      console.error(`Invalid server protocol message: ${message}`);
      this.socket.close(1002, "invalid protocol envelope");
      return;
    }
    await this.dispatch.dispatch(envelope, this.ctx);
  }

  private closed(code?: number, reason?: Buffer): void {
    const { options } = this;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.sendSampleTimer) clearInterval(this.sendSampleTimer);
    stopServingResources();
    this.outputFollowers.close();
    this.stopEnvironmentChanges?.();
    options.sessionTransport.unbind(this.socket);
    socketClosed(this.socket);
    const report = this.connection.closed(code, reason?.toString());
    console.log(
      `${logTime()} Daemon connection closed: ${describeConnectionReport(report)}.`,
    );
    if (isDeviceRemovedSignal({ code, reason: reason?.toString() })) {
      // Permanent server decision: park instead of backing off and
      // reconnecting. Local config is untouched pending an explicit repair.
      this.finish("removed");
      return;
    }
    if (this.state.refused && !options.once) {
      this.finish("refused");
      return;
    }
    if (!options.once) {
      // Agent sessions use the reconnectable outbox and keep running while
      // the control socket is replaced. Their task closure owns the old
      // scheduler until it completes.
      this.finish("reconnect");
      return;
    }
    closeAllActiveRuntimes();
    stopAllEvidenceHTTPServices();
    // Wait for in-flight tasks, but don't hang forever — a stuck task
    // should not wedge the entire reconnection lifecycle.
    const shutdownTimeout = new Promise<void>((resolve) =>
      setTimeout(resolve, 30_000),
    );
    Promise.race([options.taskScheduler.whenIdle(), shutdownTimeout])
      .then(() => this.finish("exit"))
      .catch((error: unknown) => this.rejectSession(error));
  }

  private finish(outcome: SessionOutcome): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.roster.close();
    this.stopSilenceWatch();
    if (this.state.idleTimer) {
      clearTimeout(this.state.idleTimer);
    }
    if (this.workspaceRoundTimer) {
      clearInterval(this.workspaceRoundTimer);
    }
    if (this.providerCheckTimer) clearInterval(this.providerCheckTimer);
    if (this.diskRetentionTimer) clearTimeout(this.diskRetentionTimer);
    clearOutOfBandSessionEventSink(this.outOfBandSink);
    // A session's last messages may still wait in the outbox (--once
    // ends right after them): the server takes them before the socket
    // closes, for a bounded time. A closed socket waits for nothing.
    void this.options.sessionTransport.whenSettled(outboxSettleMs).then(() => {
      this.socket.close();
      this.resolveSession(outcome);
    });
  }
}

/**
 * What the device's report depends on besides its capabilities: its
 * profiles, its official logins and the connector extensions installed on it.
 */
function deviceReportRevision(): string {
  return `${deviceProfileRevision()};${nativeLoginRevision()};${extensionsRevision()}`;
}
