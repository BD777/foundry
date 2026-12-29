/** Authenticated local control link; reconnect never starts an agent again. */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  daemonMessageTypes,
  type ChatAttachment,
  type DeviceRunner,
  type DeviceRunnerDetail,
  type DeviceRuntimeState,
  type RunSessionPayload,
  type EvidenceWorkerRequest,
} from "@bd777/foundry-protocol";
import {
  ControlOutcomeUnknownError,
  SessionNotSteerableError,
  type SessionCancelOutcome,
  type SteerOptions,
} from "../session/session-control.js";
import { writePrivateJSONAtomic } from "../platform/storage.js";
import { ownPackage } from "../install/worker-identity.js";
import {
  drainDecision,
  runnerSwitchCapMs,
  runningTurnSessions,
  type DrainDecision,
} from "./drain.js";
import { verifyExecutionPipe } from "./windows-pipe.js";
import { processIdentity } from "../platform/process/agent-processes.js";
import type { SessionGoalAction } from "../session/goals.js";
import type { ReliableSessionTransport } from "../transport/transport.js";
import type { SessionExecutionRegistry } from "../session/session-state.js";
import { executionHostPaths } from "./paths.js";
import {
  executionHostProtocol,
  type HostAck,
  type HostHandshake,
  type HostMethod,
  type HostMethods,
  type HostPush,
  type HostReply,
  type HostSnapshot,
  type IssueEnvironmentRequest,
} from "./protocol.js";
export type { IssueEnvironmentRequest };
import { errorMessage } from "../platform/utils.js";
import { PendingReplies } from "../platform/pending-replies.js";

/** How long a runner may take to answer a new connection. */
const handshakeTimeoutMs = 10_000;
/** A runner whose heartbeat is this old is not running its event loop. */
export const hostHeartbeatStaleMs = 60_000;

/** The runner's own record that its event loop runs (hostHeartbeatPath). */
export function readHostHeartbeat(
  root = executionHostPaths().root,
): { pid: number; startTime: string; at: string } | undefined {
  try {
    const beat = JSON.parse(
      readFileSync(resolve(root, "heartbeat.json"), "utf8"),
    );
    return typeof beat.pid === "number" && typeof beat.at === "string"
      ? beat
      : undefined;
  } catch {
    return undefined;
  }
}

/** The longest a started, heartbeating runner is waited for to answer. */
const serviceStartCapMs = 10 * 60_000;

/** A runner process that is alive and beating, though not answering yet. */
function runnerStarting(root?: string): boolean {
  const beat = readHostHeartbeat(root);
  return Boolean(
    beat &&
    processIdentity(beat.pid)?.startTime === beat.startTime &&
    Date.now() - Date.parse(beat.at) < hostHeartbeatStaleMs,
  );
}

/** How long a failed switch is not tried again; new turns are not held. */
const switchRetryMs = 5 * 60_000;

/**
 * Waits before a run whose acknowledgement was lost is checked and sent
 * again, then every minute until runResendCapMs.
 */
const runResendDelaysMs = [2_000, 5_000, 15_000, 30_000];
const runResendEveryMs = 60_000;
const runResendCapMs = 10 * 60_000;
/** What a client tells the device's session registry. */
export type HostRegistry = Pick<
  SessionExecutionRegistry,
  "claim" | "complete" | "setNativeWork"
>;

export class ExecutionHostClient {
  private socket?: Socket;
  private readonly pending = new PendingReplies<string>();
  private snapshot?: HostSnapshot;
  private transport?: ReliableSessionTransport;
  private earlyEnvelopes: Extract<
    HostPush,
    { type: "envelope" }
  >["envelope"][] = [];
  private registry?: HostRegistry;
  private claimed = new Map<string, { sessionId: string; inputId: string }>();
  private connecting?: Promise<void>;
  private switching?: Promise<void>;
  private closed = false;
  /** A newer runner is installed: since when this one drains. */
  private drain?: { stamp: string; since: number };
  private quietSince?: number;
  private decision?: DrainDecision;
  /** New turns waiting for the new runner, by session/input. */
  /**
   * Rises for a session each time its runs change hands here: a new run
   * asked for it, or a cancel. A delivery still retrying an older run of
   * it stops then (deliver).
   */
  private runTurns = new Map<string, number>();
  private turnRuns(sessionId: string): number {
    const turn = (this.runTurns.get(sessionId) ?? 0) + 1;
    this.runTurns.set(sessionId, turn);
    return turn;
  }
  private held = new Map<
    string,
    { workspacePath: string; payload: RunSessionPayload }
  >();
  private failure?: { error: string; at: number };
  /** Handshakes in a row the runner took and never answered. */
  private unanswered = 0;
  private reclaiming = false;
  private unavailable?: string;
  private healthSink?: (
    health: "ready" | "reclaiming" | "unavailable" | "starting",
    detail?: string,
  ) => void;
  private runnerSink?: (runner: DeviceRunner) => void;
  private reported = "";
  private token: string;
  private warnedUnsupportedServerReconnected = false;
  constructor(
    private readonly socketPath: string,
    token: string,
    private readonly serverURL?: string,
    private readonly managed?: {
      /** The host's own root when it lives beside others (roots.ts). */
      root?: string;
      entry: string;
      stamp: string;
      start: () => Promise<void>;
      stop: () => Promise<void>;
      /** Stops a wedged runner whatever its job manager says. */
      reclaim: () => Promise<void>;
    },
    /**
     * How long a runner without a heartbeat is waited for, and the waits
     * before re-sending a run whose outcome is unknown (tests shorten them).
     */
    private readonly timing?: {
      serviceStartMs?: number;
      runResendMs?: number[];
    },
  ) {
    this.token = token;
  }

  attach(transport: ReliableSessionTransport, registry: HostRegistry): void {
    this.transport = transport;
    this.registry = registry;
    if (this.snapshot) this.adopt(this.snapshot);
    for (const envelope of this.earlyEnvelopes)
      transport.send(envelope.type, envelope.payload, envelope.id);
    this.earlyEnvelopes = [];
  }
  /** The host's latest snapshot, undefined before its first. */
  latest(): HostSnapshot | undefined {
    return this.snapshot;
  }
  connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }
  /** Retiring: the host takes no session it does not hold (protocol.ts). */
  async retire(retiring = true): Promise<void> {
    await this.command("retire", { retiring });
  }
  /** Closes the session's idle agent in this host; false while it works. */
  async releaseSession(sessionId: string): Promise<boolean> {
    return (await this.command("release_session", { sessionId })).released;
  }
  /** Asks the host to stop taking work; true when it may be stopped now. */
  async prepareStop(mode: "idle" | "boundary" | "now"): Promise<boolean> {
    return (await this.send("prepare_upgrade", { mode })).ready;
  }
  hasSession(sessionId: string): boolean {
    if (this.heldFor(sessionId).length) return true;
    return (
      this.snapshot?.claims.some((claim) => claim.sessionId === sessionId) ===
        true || this.snapshot?.background.includes(sessionId) === true
    );
  }
  /** The runner's latest admission sample, or none while it is unavailable. */
  runtimeState(): DeviceRuntimeState | undefined {
    return this.socket && !this.socket.destroyed
      ? this.snapshot?.runtimeState
      : undefined;
  }
  owns(sessionId: string, inputId: string): boolean {
    if (this.held.has(`${sessionId}/${inputId}`)) return true;
    return (
      this.snapshot?.claims.some(
        (claim) => claim.sessionId === sessionId && claim.inputId === inputId,
      ) === true
    );
  }
  async open(): Promise<void> {
    if (this.closed) throw new Error("Execution host client is closed.");
    if (this.switching) return this.switching;
    if (this.connecting) return this.connecting;
    if (this.socket && !this.socket.destroyed) return;
    this.connecting = this.connect()
      .catch(async (error) => {
        if (
          this.closed ||
          !this.managed ||
          !this.serverURL ||
          /Another live worker|authentication failed|identity or protocol/.test(
            String(error),
          )
        )
          throw error;
        if (error instanceof ControlOutcomeUnknownError) {
          // It took the connection and never answered: its process lives,
          // but maybe not its event loop. A registered job proves nothing.
          this.unanswered++;
          if (!this.hostWedged()) throw error;
          await this.reclaim();
          return;
        }
        // The registered service may have stopped or be recovering. Recreate
        // it only through its manager, never as an unmanaged child.
        await this.managed.start().catch(() => undefined);
        await this.awaitService();
      })
      .then(
        () => {
          this.unanswered = 0;
          this.unavailable = undefined;
        },
        (error) => {
          this.unavailable = errorMessage(error);
          throw error;
        },
      )
      .finally(() => {
        this.connecting = undefined;
        this.noteHealth();
      });
    return this.connecting;
  }
  /**
   * Whether an unanswering runner is wedged rather than slow: its heartbeat
   * stopped, or, with no heartbeat of its live process to read, it left
   * three handshakes in a row unanswered.
   */
  private hostWedged(): boolean {
    const beat = readHostHeartbeat(this.managed?.root);
    if (beat && processIdentity(beat.pid)?.startTime === beat.startTime)
      return (
        Date.now() - Date.parse(beat.at) >= hostHeartbeatStaleMs &&
        this.unanswered >= 2
      );
    return this.unanswered >= 3;
  }
  /** Replaces a wedged runner: stop its job, kill its owner by identity, start. */
  private async reclaim(): Promise<void> {
    this.reclaiming = true;
    this.noteHealth();
    this.reportRunner();
    const beat = readHostHeartbeat(this.managed?.root);
    const age = beat
      ? `its heartbeat is ${Math.round((Date.now() - Date.parse(beat.at)) / 1000)} s old`
      : "no heartbeat";
    console.error(
      `${new Date().toISOString()} Execution host did not answer ${this.unanswered} handshakes and ${age}; reclaiming it (its stalls.log may say why).`,
    );
    try {
      await this.managed!.reclaim();
      await this.managed!.start();
      await this.awaitService();
      this.unanswered = 0;
    } finally {
      this.reclaiming = false;
    }
  }
  /** The runner as the connection service sees it, for its health record. */
  hostHealth(): "ready" | "reclaiming" | "unavailable" | "starting" {
    if (this.reclaiming) return "reclaiming";
    if (this.socket && !this.socket.destroyed && this.snapshot) return "ready";
    return this.unavailable ? "unavailable" : "starting";
  }
  setHealthSink(
    sink:
      | ((
          health: ReturnType<ExecutionHostClient["hostHealth"]>,
          detail?: string,
        ) => void)
      | undefined,
  ): void {
    this.healthSink = sink;
    this.noteHealth();
  }
  private noteHealth(): void {
    this.healthSink?.(this.hostHealth(), this.unavailable);
  }
  private async connect(): Promise<void> {
    if (this.closed) throw new Error("Execution host client is closed.");
    const socket = connect(this.socketPath);
    await new Promise<void>((done, reject) => {
      socket.once("connect", done);
      socket.once("error", reject);
    });
    if (this.closed) {
      socket.destroy();
      throw new Error("Execution host client is closed.");
    }
    try {
      await verifyExecutionPipe(socket, this.socketPath, this.token);
    } catch (error) {
      socket.destroy();
      throw error;
    }
    this.socket = socket;
    const lines = createInterface({ input: socket });
    // readline forwards its input's errors as its own error event. A broken
    // pipe during service replacement must close the link, not the worker.
    lines.on("error", () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      lines.close();
      this.pending.rejectAll(
        () =>
          new ControlOutcomeUnknownError(
            "Execution host acknowledgement lost; outcome unknown. Reconnect before retrying.",
          ),
      );
      // Keep claims while disconnected. Never call a still-running host's
      // executions orphaned just because its control socket dropped.
    });
    lines.on("line", (line) => {
      let message: HostPush | HostReply;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if ("type" in message) {
        if (message.type === "snapshot") {
          this.adopt(message);
          return;
        }
        const envelope = message.envelope;
        if (envelope.type === daemonMessageTypes.dispatchTiming) {
          this.transport?.sendBestEffort(envelope.type, envelope.payload);
          return;
        }
        // Without an attached outbox the host retains and replays the event.
        if (this.transport)
          this.transport.send(envelope.type, envelope.payload, envelope.id);
        else this.earlyEnvelopes.push(envelope);
        return;
      }
      if (!message.id) return;
      if ("error" in message)
        this.pending.reject(
          message.id,
          message.outcomeUnknown
            ? new ControlOutcomeUnknownError(message.error)
            : new Error(message.error),
        );
      else this.pending.resolve(message.id, message.result);
    });
    const identity = processIdentity(process.pid);
    if (!identity) {
      socket.destroy();
      throw new Error("Cannot verify worker identity");
    }
    try {
      // A live runner answers at once; one that does not is suspect.
      const handshake: HostHandshake = {
        token: this.token,
        owner: { pid: process.pid, startTime: identity.startTime },
      };
      const snapshot = (await this.exchange(
        handshake,
        Number(
          process.env.FOUNDRY_EXECUTION_HANDSHAKE_TIMEOUT_MS ||
            handshakeTimeoutMs,
        ),
      )) as HostSnapshot;
      if (
        (this.serverURL && snapshot.serverURL !== this.serverURL) ||
        snapshot.protocol !== executionHostProtocol ||
        processIdentity(snapshot.pid)?.startTime !== snapshot.startTime
      )
        throw new Error("Execution host identity or protocol does not match");
      this.adopt(snapshot);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
  private adopt(snapshot: HostSnapshot): void {
    this.snapshot = snapshot;
    if (!this.registry) return;
    this.registry.setNativeWork(snapshot.nativeWork ?? []);
    const next = new Map(
      snapshot.claims.map((claim) => [
        `${claim.sessionId}/${claim.inputId}`,
        claim,
      ]),
    );
    for (const [key, claim] of this.claimed)
      if (!next.has(key))
        this.registry.complete(claim.sessionId, claim.inputId);
    for (const [key, claim] of next)
      if (!this.claimed.has(key))
        this.registry.claim(claim.sessionId, claim.inputId);
    this.claimed = next;
  }
  private send<M extends HostMethod>(
    method: M,
    request: HostMethods[M]["request"],
  ): Promise<HostMethods[M]["result"]> {
    return this.exchange(
      { ...request, method },
      method === "evidence" ? 15 * 60_000 : 35_000,
    ) as Promise<HostMethods[M]["result"]>;
  }
  /** Sends one line and waits for the answer with its id. */
  private exchange(
    request: HostHandshake | { method: HostMethod },
    timeoutMs: number,
  ): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.destroyed)
      return Promise.reject(new Error("Execution host is disconnected"));
    const id = randomUUID();
    const reply = this.pending.wait(id, {
      timeout: {
        ms: timeoutMs,
        error: () => {
          // A runner that cannot answer a snapshot is not running its loop:
          // drop the link, so the next open() can tell slow from wedged.
          if ("method" in request && request.method === "snapshot")
            socket.destroy();
          return new ControlOutcomeUnknownError(
            "Execution host acknowledgement timed out; outcome unknown.",
          );
        },
      },
    });
    try {
      socket.write(`${JSON.stringify({ ...request, id })}\n`);
    } catch (error) {
      this.pending.reject(id, error as Error);
    }
    return reply;
  }
  /**
   * Waits for the runner to answer. A runner that has started but is still
   * recovering (its heartbeat is fresh, its socket not yet open) is waited
   * for up to serviceStartCapMs; one that never shows a heartbeat, only the
   * base wait (DEV-072: a runner took 107 s, a 100-try loop gave up at 10 s).
   */
  private async awaitService(): Promise<void> {
    let last: unknown;
    const started = Date.now();
    const base = this.timing?.serviceStartMs ?? 60_000;
    for (;;) {
      if (this.closed) throw new Error("Execution host client is closed.");
      try {
        await this.connect();
        return;
      } catch (error) {
        last = error;
      }
      const waited = Date.now() - started;
      if (
        waited >= serviceStartCapMs ||
        (waited >= base && !runnerStarting(this.managed?.root))
      )
        break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const reason = errorMessage(last ?? "");
    throw new Error(
      `The session runner did not start answering within ${Math.round((Date.now() - started) / 1000)} s${reason ? ` (${reason})` : ""}.`,
    );
  }
  private async command<M extends HostMethod>(
    method: M,
    request: HostMethods[M]["request"],
  ): Promise<HostMethods[M]["result"]> {
    await this.open();
    if (this.switching) await this.switching;
    return this.send(method, request);
  }
  private targetChanged(snapshot: HostSnapshot): boolean {
    if (!this.managed) return false;
    let entry = snapshot.entry;
    if (!entry) {
      try {
        const identity = JSON.parse(
          readFileSync(
            resolve(executionHostPaths().root, "identity.json"),
            "utf8",
          ),
        );
        if (
          identity.pid === snapshot.pid &&
          identity.startTime === snapshot.startTime
        )
          entry = identity.entry;
      } catch {}
    }
    return Boolean(
      entry &&
      (entry !== this.managed.entry ||
        (snapshot.runtimeStamp &&
          snapshot.runtimeStamp !== this.managed.stamp)),
    );
  }
  /**
   * Since when the runner drains, kept across a connection-service restart
   * and across a newer release installed while it still drains: the old
   * runner is the same, and the hold it already spent is not spent again.
   */
  private beginDrain(): void {
    if (this.drain || !this.managed) return;
    const path = resolve(executionHostPaths().root, "switch.json");
    const stamp = this.managed.stamp;
    try {
      const kept = JSON.parse(readFileSync(path, "utf8"));
      if (Number.isFinite(kept.since)) {
        this.drain = { stamp, since: kept.since };
        if (kept.stamp === stamp) return;
      }
    } catch {}
    this.drain ??= { stamp, since: Date.now() };
    try {
      writePrivateJSONAtomic(path, this.drain);
    } catch (error) {
      console.error(
        `Execution host drain start not kept across restart: ${errorMessage(error)}`,
      );
    }
  }
  private endDrain(): void {
    this.drain = undefined;
    this.quietSince = undefined;
    this.decision = undefined;
    this.failure = undefined;
    try {
      unlinkSync(resolve(executionHostPaths().root, "switch.json"));
    } catch {}
  }
  /** Whether new turns wait for the new runner now. */
  private holding(): boolean {
    return (
      !!this.drain &&
      !this.failure &&
      (this.switching !== undefined || this.decision?.action !== "wait"
        ? true
        : this.decision.hold)
    );
  }
  private async upgradeIfIdle(snapshot: HostSnapshot): Promise<void> {
    if (!this.managed || !this.serverURL || this.switching || this.pending.size)
      return;
    if (!this.targetChanged(snapshot)) {
      if (this.drain) this.endDrain();
      this.flushHeld();
      if (snapshot.draining) await this.send("cancel_upgrade", {});
      return;
    }
    this.beginDrain();
    if (this.failure && Date.now() - this.failure.at < switchRetryMs) {
      this.flushHeld();
      return;
    }
    const now = Date.now();
    if (runningTurnSessions(snapshot).length) this.quietSince = undefined;
    else this.quietSince ??= now;
    this.decision = drainDecision(
      snapshot,
      this.drain!.since,
      now,
      this.quietSince,
    );
    if (this.decision.action === "wait") {
      if (!this.decision.hold) this.flushHeld();
      return;
    }
    await this.switchRunner(this.decision.mode);
  }
  /**
   * Replaces the runner. It is asked first (it refuses new work from then
   * on); one that refuses a "now" is stopped directly: its turns were
   * stopped already.
   */
  private async switchRunner(
    mode: "idle" | "boundary" | "now",
    started?: () => void,
  ): Promise<void> {
    if (this.switching) return this.switching;
    this.switching = (async () => {
      const { ready } = await this.send("prepare_upgrade", { mode });
      if (!ready && mode !== "now") return;
      if (this.closed) return;
      // No RPC can cross this point: command() waits for the replacement,
      // while the old owner has atomically refused new work.
      this.socket?.destroy();
      this.socket = undefined;
      await this.managed!.stop();
      if (this.closed) return;
      await this.managed!.start();
      started?.();
      await this.awaitService();
      this.endDrain();
    })()
      .catch(async (error) => {
        this.failure = {
          error: errorMessage(error),
          at: Date.now(),
        };
        // If stopping failed, release the old service's drain rather than
        // leaving it frozen. If it is gone, the next open asks its manager.
        try {
          await this.connect();
          await this.send("cancel_upgrade", {});
        } catch {}
        throw error;
      })
      .finally(() => {
        this.switching = undefined;
        this.flushHeld();
        this.reportRunner();
      });
    this.reportRunner();
    await this.switching;
  }
  private heldFor(sessionId: string, inputId?: string): string[] {
    return [...this.held.keys()].filter(
      (key) =>
        key.startsWith(`${sessionId}/`) &&
        (inputId === undefined || key === `${sessionId}/${inputId}`),
    );
  }
  /**
   * Drops the session's turns held for the new runner, unsent and
   * unreported, and stops a delivery of it still retrying: its chat was
   * deleted (session_purge). Returns how many were held.
   */
  dropHeld(sessionId: string): number {
    this.turnRuns(sessionId);
    const held = this.heldFor(sessionId);
    for (const key of held) this.held.delete(key);
    if (held.length) this.reportRunner();
    return held.length;
  }
  /** Held turns go to whichever runner serves now. */
  private flushHeld(): void {
    if (this.holding() || !this.held.size) return;
    const held = [...this.held.values()];
    this.held.clear();
    for (const { workspacePath, payload } of held)
      void this.deliver(workspacePath, payload).catch((error) =>
        console.error(
          `Execution dispatch acknowledgement: ${errorMessage(error)}`,
        ),
      );
    this.reportRunner();
  }
  /** The runner as the device's owner sees it. */
  runner(): DeviceRunner {
    const snapshot = this.snapshot;
    const drain = this.drain;
    const decision = this.decision;
    return {
      version: snapshot?.version,
      ...(drain ? { targetVersion: ownPackage().version } : {}),
      state: this.switching
        ? "switching"
        : this.reclaiming ||
            (this.unavailable && (!this.socket || this.socket.destroyed))
          ? "unavailable"
          : !drain
            ? "current"
            : this.failure
              ? "failed"
              : "pending",
      ...(drain
        ? {
            pendingSince: new Date(drain.since).toISOString(),
            deadline: new Date(drain.since + runnerSwitchCapMs).toISOString(),
          }
        : {}),
      runningTurns: snapshot ? runningTurnSessions(snapshot).length : 0,
      heldTurns: this.held.size,
      backgroundSessions: snapshot?.background.length ?? 0,
      ...(drain && decision?.action === "wait" && decision.waitingFor
        ? { waitingFor: decision.waitingFor }
        : {}),
      ...(this.failure ? { error: this.failure.error } : {}),
      ...(this.reclaiming ? { reclaiming: true } : {}),
      ...(!this.failure &&
      this.unavailable &&
      (!this.socket || this.socket.destroyed)
        ? { error: this.unavailable }
        : {}),
    };
  }
  /** The turns a "switch now" would stop, and sessions with background tasks. */
  runnerDetail(): DeviceRunnerDetail {
    const snapshot = this.snapshot;
    const turns: DeviceRunnerDetail["turns"] = [];
    const seen = new Set<string>();
    for (const claim of snapshot?.claims ?? []) {
      seen.add(claim.sessionId);
      turns.push({ sessionId: claim.sessionId, inputId: claim.inputId });
    }
    for (const sessionId of snapshot?.ownTurns ?? [])
      if (!seen.has(sessionId)) {
        seen.add(sessionId);
        turns.push({ sessionId });
      }
    for (const sessionId of snapshot?.background ?? [])
      if (sessionId && !seen.has(sessionId)) {
        seen.add(sessionId);
        turns.push({ sessionId, background: true });
      }
    return { runner: this.runner(), turns };
  }
  /** Sends the runner to the server when it changed (or always, when asked). */
  setRunnerSink(sink: ((runner: DeviceRunner) => void) | undefined): void {
    this.runnerSink = sink;
    this.reported = "";
    this.reportRunner();
  }
  private reportRunner(): void {
    if (
      !this.runnerSink ||
      (!this.snapshot && this.hostHealth() === "starting")
    )
      return;
    const runner = this.runner();
    const value = JSON.stringify(runner);
    if (value === this.reported) return;
    this.reported = value;
    this.runnerSink(runner);
  }
  /**
   * The owner's "switch now": stops exactly the turns they reviewed (the
   * sessions stay and continue with their next message), then switches.
   * Refused when another turn started since they looked.
   */
  async switchNow(
    reviewed: Array<{ sessionId: string; inputId?: string }>,
  ): Promise<{ switched: boolean }> {
    await this.refresh();
    if (!this.drain) return { switched: true };
    const known = new Set(
      reviewed.map((turn) => `${turn.sessionId}/${turn.inputId ?? ""}`),
    );
    const turns = this.runnerDetail().turns.filter((turn) => !turn.background);
    const unreviewed = turns.filter(
      (turn) => !known.has(`${turn.sessionId}/${turn.inputId ?? ""}`),
    );
    if (unreviewed.length)
      throw new RunnerTurnsChangedError(
        "Another turn started since the list was shown; review it again.",
      );
    await Promise.allSettled(
      turns.map((turn) => this.cancel(turn.sessionId, turn.inputId)),
    );
    for (let i = 0; i < 60 && this.snapshot?.claims.length; i++) {
      await new Promise((done) => setTimeout(done, 500));
      this.adopt(await this.command("snapshot", {}));
    }
    const snapshot = this.snapshot;
    if (!this.drain || !snapshot) return { switched: true };
    // The owner's answer comes once the old runner is stopped and the new
    // one started; a new runner may take minutes to recover before it
    // answers, which the runner state shows as switching (DEV-072).
    let started = false;
    let markStarted!: () => void;
    const startedSignal = new Promise<void>((done) => (markStarted = done));
    const switching = this.switchRunner("now", () => {
      started = true;
      markStarted();
    });
    switching.catch(() => {});
    await Promise.race([switching, startedSignal]);
    return { switched: started || !this.drain };
  }
  async refresh(): Promise<void> {
    const snapshot = await this.command("snapshot", {});
    this.adopt(snapshot);
    try {
      await this.upgradeIfIdle(snapshot);
    } finally {
      this.reportRunner();
    }
  }
  async run(workspacePath: string, payload: RunSessionPayload): Promise<void> {
    if (this.holding()) {
      const key = `${payload.session.id}/${payload.session.input?.id ?? ""}`;
      if (!this.owns(payload.session.id, payload.session.input?.id ?? "")) {
        // The server keeps it queued until the new runner starts it.
        this.held.set(key, { workspacePath, payload });
        this.reportRunner();
        return;
      }
    }
    await this.deliver(workspacePath, payload);
  }
  /**
   * Sends a run until the host answers it. When its acknowledgement times
   * out or the link drops, the host may or may not have taken the input:
   * its snapshot tells, and one that has not is sent it again, which it
   * takes only once (executions.ts: claims by dispatch key). Nothing else
   * sends it again on this server connection. Past runResendCapMs the
   * error is the caller's; the input stays queued on the server.
   */
  private async deliver(
    workspacePath: string,
    payload: RunSessionPayload,
  ): Promise<void> {
    const sessionId = payload.session.id;
    const inputId = payload.session.input?.id ?? "";
    const turn = this.turnRuns(sessionId);
    const delays = this.timing?.runResendMs ?? runResendDelaysMs;
    const every = this.timing?.runResendMs?.at(-1) ?? runResendEveryMs;
    const started = Date.now();
    let unknown: unknown;
    for (let attempt = 0; ; attempt++) {
      if (unknown !== undefined) {
        const delay = delays[attempt - 1] ?? every;
        if (this.closed || Date.now() - started + delay > runResendCapMs)
          throw unknown;
        console.error(
          `Execution dispatch ${sessionId} ${inputId}: ${errorMessage(unknown)} Checking the runner again in ${Math.round(delay / 1000)} s.`,
        );
        await new Promise((done) => setTimeout(done, delay));
        // The server sent a newer run of the session, or canceled it: this
        // one is not sent again (the newer one has its own delivery).
        if (this.runTurns.get(sessionId) !== turn) {
          console.error(
            `Execution dispatch ${sessionId} ${inputId}: superseded or canceled while its answer was unknown; not sent again.`,
          );
          return;
        }
        try {
          await this.refresh();
          if (this.owns(sessionId, inputId)) return;
        } catch (error) {
          unknown = error;
          continue;
        }
      }
      try {
        await this.command("run", { workspacePath, payload });
      } catch (error) {
        // A definite refusal stands, first or after a lost answer; only a
        // lost answer is sent again.
        if (!(error instanceof ControlOutcomeUnknownError)) throw error;
        unknown = error;
        continue;
      }
      await this.refresh();
      return;
    }
  }
  async steer(
    sessionId: string,
    inputId: string | undefined,
    message: string,
    attachments: ChatAttachment[],
    sentBySessionId?: string,
    options?: SteerOptions,
  ): Promise<void> {
    // Its turn has not started: the server holds the message for it.
    if (this.heldFor(sessionId).length) throw new SessionNotSteerableError();
    await this.command("steer", {
      sessionId,
      inputId,
      message,
      attachments,
      sentBySessionId,
      ...(options?.delivery
        ? {
            delivery: options.delivery,
            boundaryLimitMs: options.boundaryLimitMs,
          }
        : {}),
      ...(options?.annotations?.length
        ? { annotations: options.annotations }
        : {}),
      ...(options?.choices ? { choices: options.choices } : {}),
    });
  }
  async cancel(
    sessionId: string,
    inputId?: string,
  ): Promise<SessionCancelOutcome> {
    this.turnRuns(sessionId);
    const held = this.heldFor(sessionId, inputId);
    if (held.length) {
      for (const key of held) {
        this.held.delete(key);
        this.transport?.send(daemonMessageTypes.sessionCompleted, {
          sessionId,
          inputId: key.slice(sessionId.length + 1) || undefined,
          error: "Session canceled before it started.",
        });
      }
      this.reportRunner();
      return { inputId, stopped: true };
    }
    return this.command("cancel", { sessionId, inputId });
  }
  async stopBackground(sessionId: string, taskId: string): Promise<void> {
    await this.command("stop_background", { sessionId, taskId });
  }
  async controlGoal(
    sessionId: string,
    action: SessionGoalAction,
  ): Promise<void> {
    await this.command("control_goal", { sessionId, action });
  }
  /** The daemon's server connection resumed; reconcile host-local runtimes. */
  async serverReconnected(): Promise<void> {
    try {
      await this.command("server_reconnected", {});
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Unsupported execution host command")
      ) {
        if (!this.warnedUnsupportedServerReconnected) {
          this.warnedUnsupportedServerReconnected = true;
          console.error(
            `${new Date().toISOString()} The execution host predates Foundry tools reconciliation after a server reconnect; keeping it until it drains.`,
          );
        }
        return;
      }
      throw error;
    }
  }
  async issueEnvironment(payload: IssueEnvironmentRequest): Promise<unknown> {
    return this.command("issue_environment", { payload });
  }
  async evidence(payload: EvidenceWorkerRequest): Promise<unknown> {
    return this.command("evidence", { payload });
  }
  reportOwnTurns(): void {
    for (const sessionId of this.snapshot?.ownTurns ?? [])
      this.transport?.send("session_turn", { sessionId, running: true });
  }
  acknowledge(envelopeId: string): void {
    if (this.socket && !this.socket.destroyed)
      this.socket.write(
        `${JSON.stringify({ method: "ack", envelopeId } satisfies HostAck)}\n`,
      );
  }
  /**
   * The host is gone for good: its claims no longer pin sessions in the
   * daemon's registry (the host's own record reports them interrupted).
   */
  releaseClaims(): void {
    for (const claim of this.claimed.values())
      this.registry?.complete(claim.sessionId, claim.inputId);
    this.claimed = new Map();
  }
  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.pending.rejectAll(
      () =>
        new ControlOutcomeUnknownError(
          "Execution host client closed; pending outcome unknown.",
        ),
    );
  }
  async shutdown(): Promise<void> {
    this.close();
    await Promise.allSettled([this.connecting, this.switching].filter(Boolean));
  }
}

export class RunnerTurnsChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerTurnsChangedError";
  }
}
