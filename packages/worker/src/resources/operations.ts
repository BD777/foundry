// Operations on leased resources (resource_operate, resource_reset): the
// device side of fencing. Each instance (key) keeps a fence: the generation
// below which requests are refused (stale_lease) even when they arrive
// late, raised by resets and by an exclusive lease's newer generation.
// Shared leases (request.shared) run side by side and do not raise it; one
// that ends alone is reset by generation (leaseOnly) and its generation is
// refused from then on. Each lease has its own provider session, its
// requests run one at a time (different leases at once), and the session
// is reset and closed when its lease is fenced or ended, or after it idles.

import type {
  ResourceActionResult,
  ResourceOperateRequest,
  ResourceOperateResult,
  ResourceResetRequest,
  ResourceResetResult,
} from "@bd777/foundry-protocol";
import { execBounded } from "./exec.js";
import {
  ProviderError,
  ProviderRegistry,
  type ProviderSession,
} from "./provider.js";
import { createCuaDriverProvider } from "./providers/cua-driver.js";
import { errorMessage } from "../platform/utils.js";
import { KeyedSerialQueue } from "../platform/serial-queue.js";
import { opKind } from "../platform/slow-ops.js";

export const defaultDeadlineMs = 30_000;
export const maxDeadlineMs = 120_000;
export const sessionIdleMs = 5 * 60_000;
/**
 * How long a session of a provider that survives a disconnect stays open
 * without the server link. The server keeps a device's leases through
 * its own grace (two minutes); a reconnect fences stale generations anyway.
 */
export const disconnectGraceMs = 5 * 60_000;

interface OpenSession {
  key: string;
  backend: string;
  leaseId: string;
  generation: number;
  session: ProviderSession;
  idleTimer?: NodeJS.Timeout;
  /** Ends the session when the server link stays away. */
  graceTimer?: NodeJS.Timeout;
}

interface InFlight {
  generation: number;
  controller: AbortController;
}

interface InstanceState {
  fence: number;
  /** Generations of shared leases ended one by one (leaseOnly resets). */
  ended: Set<number>;
  /** Each lease's requests, one at a time; different leases at once. */
  requests: KeyedSerialQueue;
  /** The open provider session of each lease, by lease id. */
  sessions: Map<string, OpenSession>;
  inFlight: Set<InFlight>;
}

export interface ResourceOperationsOptions {
  providers?: ProviderRegistry;
  platform?: NodeJS.Platform;
  idleMs?: number;
  disconnectGraceMs?: number;
  /** Shows a notice to the person at the device (macOS: a notification). */
  notify?: (message: string) => Promise<void>;
}

export class ResourceOperations {
  private readonly instances = new Map<string, InstanceState>();
  private readonly providers: ProviderRegistry;
  private readonly platform: NodeJS.Platform;
  private readonly idleMs: number;
  private readonly graceMs: number;
  private readonly notify: (message: string) => Promise<void>;

  constructor(options: ResourceOperationsOptions = {}) {
    this.providers =
      options.providers ?? new ProviderRegistry([createCuaDriverProvider()]);
    this.platform = options.platform ?? process.platform;
    this.idleMs = options.idleMs ?? sessionIdleMs;
    this.graceMs = options.disconnectGraceMs ?? disconnectGraceMs;
    this.notify =
      options.notify ?? ((message) => macNotification(message, this.platform));
  }

  /** The generation an instance is fenced at (0 when never seen). */
  fence(key: string): number {
    return this.instances.get(key)?.fence ?? 0;
  }

  async operate(
    request: ResourceOperateRequest,
  ): Promise<ResourceOperateResult> {
    const refused = this.refuse(request);
    if (refused) return refused;
    const state = this.state(request.key);
    if (refusedGeneration(state, request.generation))
      return stale(request.generation, state.fence);
    if (!request.shared && request.generation > state.fence)
      this.raiseFence(state, request.generation);
    const deadlineMs = Math.min(
      request.deadlineMs > 0 ? request.deadlineMs : defaultDeadlineMs,
      this.providers.get(request.backend)?.maxDeadlineMs ?? maxDeadlineMs,
    );
    const controller = new AbortController();
    const flight: InFlight = { generation: request.generation, controller };
    state.inFlight.add(flight);
    const timer = setTimeout(
      () =>
        controller.abort(
          new ProviderError(
            "timeout",
            `the operation ran past its ${deadlineMs} ms deadline`,
          ),
        ),
      deadlineMs,
    );
    timer.unref();
    try {
      return await state.requests.run(
        request.leaseId,
        () => this.run(state, request, controller.signal),
        opKind("resource_operate", request),
      );
    } catch (error) {
      return {
        results: [],
        error: errorMessage(error),
        errorCode:
          error instanceof ProviderError ? error.code : "backend_error",
      };
    } finally {
      clearTimeout(timer);
      state.inFlight.delete(flight);
    }
  }

  /**
   * Fences an instance at generation: older requests are aborted and
   * refused, the older leases' sessions are reset and closed. leaseOnly
   * ends the one lease at generation instead, leaving the others.
   */
  async reset(request: ResourceResetRequest): Promise<ResourceResetResult> {
    const result: ResourceResetResult = {
      resourceId: request.resourceId,
      generation: request.generation,
    };
    try {
      const state = this.state(request.key);
      if (request.leaseOnly) {
        state.ended.add(request.generation);
        this.abortFlights(
          state,
          (generation) => generation === request.generation,
          "ended",
        );
      } else if (request.generation > state.fence)
        this.raiseFence(state, request.generation);
      await this.endRefused(state);
    } catch (error) {
      result.error = errorMessage(error);
    }
    if (request.notify)
      await this.notify(request.notify).catch(() => undefined);
    return result;
  }

  /** Aborts everything and closes every session (shutdown). */
  async closeAll(): Promise<void> {
    await this.release(() => true);
  }

  /**
   * The server link dropped: aborts what is in flight (no answer can reach
   * the server) and closes every session, except those of providers that
   * survive a disconnect, which stay open for the grace period unless their
   * lease operates them again.
   */
  async suspendAll(): Promise<void> {
    await this.release((open) => {
      if (!this.providers.get(open.backend)?.survivesDisconnect) return true;
      open.graceTimer ??= setTimeout(() => {
        open.graceTimer = undefined;
        const state = this.instances.get(open.key);
        if (state?.sessions.get(open.leaseId) !== open) return;
        state.sessions.delete(open.leaseId);
        void this.end(open);
      }, this.graceMs);
      open.graceTimer.unref();
      return false;
    });
  }

  private async release(ends: (open: OpenSession) => boolean): Promise<void> {
    const ending: Promise<void>[] = [];
    for (const state of this.instances.values()) {
      for (const flight of state.inFlight)
        flight.controller.abort(
          new ProviderError(
            "aborted",
            "the worker disconnected from the server",
          ),
        );
      for (const [leaseId, open] of state.sessions)
        if (ends(open)) {
          state.sessions.delete(leaseId);
          ending.push(this.end(open));
        }
    }
    await Promise.all(ending);
  }

  /** Ends the sessions of leases the instance now refuses. */
  private async endRefused(state: InstanceState): Promise<void> {
    const ending: Promise<void>[] = [];
    for (const [leaseId, open] of state.sessions)
      if (refusedGeneration(state, open.generation)) {
        state.sessions.delete(leaseId);
        ending.push(this.end(open));
      }
    await Promise.all(ending);
  }

  private refuse(
    request: ResourceOperateRequest,
  ): ResourceOperateResult | undefined {
    const provider = this.providers.get(request.backend);
    if (!provider)
      return {
        results: [],
        errorCode: "backend_unsupported",
        error: `this worker has no ${request.backend || "(unnamed)"} backend`,
      };
    if (provider.type !== request.type)
      return {
        results: [],
        errorCode: "backend_unsupported",
        error: `${provider.id} operates ${provider.type}, not ${request.type}`,
      };
    if (!provider.platforms.includes(this.platform))
      return {
        results: [],
        errorCode: "unsupported_platform",
        error: `${provider.id} does not run on ${this.platform}`,
      };
    if (!Array.isArray(request.actions) || request.actions.length === 0)
      return {
        results: [],
        errorCode: "invalid_request",
        error: "no actions to run",
      };
    return undefined;
  }

  private async run(
    state: InstanceState,
    request: ResourceOperateRequest,
    signal: AbortSignal,
  ): Promise<ResourceOperateResult> {
    // A reset or a newer lease may have come while this one waited.
    if (refusedGeneration(state, request.generation))
      return stale(request.generation, state.fence);
    if (signal.aborted) return aborted(signal);
    await this.endRefused(state);
    let opened = false;
    let current = state.sessions.get(request.leaseId);
    if (
      !current ||
      !current.session.alive ||
      current.backend !== request.backend ||
      current.generation !== request.generation
    ) {
      if (current) {
        state.sessions.delete(request.leaseId);
        await this.end(current);
      }
      const provider = this.providers.get(request.backend)!;
      const session = await provider.open(request.key, {
        id: request.leaseId,
        generation: request.generation,
      });
      current = {
        key: request.key,
        backend: request.backend,
        leaseId: request.leaseId,
        generation: request.generation,
        session,
      };
      if (refusedGeneration(state, request.generation) || signal.aborted) {
        await this.end(current);
        return signal.aborted
          ? aborted(signal)
          : stale(request.generation, state.fence);
      }
      state.sessions.set(request.leaseId, current);
      opened = true;
    }
    if (current.idleTimer) clearTimeout(current.idleTimer);
    if (current.graceTimer) clearTimeout(current.graceTimer);
    current.graceTimer = undefined;
    const results: ResourceActionResult[] = [];
    for (const action of request.actions) {
      if (signal.aborted) {
        const reason = abortReason(signal);
        results.push({
          op: action.op,
          ok: false,
          errorCode: reason.code,
          error: reason.message,
        });
        break;
      }
      const result = await current.session.invoke(action, signal);
      results.push(result);
      if (!result.ok) break;
    }
    if (state.sessions.get(request.leaseId) === current)
      this.idle(state, current);
    return { results, ...(opened ? { opened } : {}) };
  }

  private idle(state: InstanceState, open: OpenSession): void {
    const idleMs = this.providers.get(open.backend)?.idleCloseMs ?? this.idleMs;
    if (idleMs === 0) return;
    open.idleTimer = setTimeout(() => {
      if (state.sessions.get(open.leaseId) !== open) return;
      state.sessions.delete(open.leaseId);
      void this.end(open);
    }, idleMs);
    open.idleTimer.unref();
  }

  private async end(open: OpenSession): Promise<void> {
    if (open.idleTimer) clearTimeout(open.idleTimer);
    if (open.graceTimer) clearTimeout(open.graceTimer);
    await open.session.reset().catch(() => undefined);
    await open.session.close().catch(() => undefined);
  }

  private raiseFence(state: InstanceState, generation: number): void {
    state.fence = generation;
    for (const ended of state.ended)
      if (ended < generation) state.ended.delete(ended);
    this.abortFlights(
      state,
      (flight) => flight < generation,
      `superseded by ${generation}`,
    );
  }

  private abortFlights(
    state: InstanceState,
    matches: (generation: number) => boolean,
    why: string,
  ): void {
    for (const flight of state.inFlight)
      if (matches(flight.generation))
        flight.controller.abort(
          new ProviderError(
            "stale_lease",
            `lease generation ${flight.generation} was ${why}`,
          ),
        );
  }

  private state(key: string): InstanceState {
    let state = this.instances.get(key);
    if (!state) {
      state = {
        fence: 0,
        ended: new Set(),
        requests: new KeyedSerialQueue(),
        sessions: new Map(),
        inFlight: new Set(),
      };
      this.instances.set(key, state);
    }
    return state;
  }
}

/** The instance refuses generation: fenced, or a shared lease that ended. */
function refusedGeneration(state: InstanceState, generation: number): boolean {
  return generation < state.fence || state.ended.has(generation);
}

function stale(generation: number, fence: number): ResourceOperateResult {
  return {
    results: [],
    errorCode: "stale_lease",
    error: `lease generation ${generation} is older than this resource's ${fence}`,
  };
}

function abortReason(signal: AbortSignal): ProviderError {
  return signal.reason instanceof ProviderError
    ? signal.reason
    : new ProviderError("aborted", "the operation was aborted");
}

function aborted(signal: AbortSignal): ResourceOperateResult {
  const reason = abortReason(signal);
  return { results: [], errorCode: reason.code, error: reason.message };
}

/** A macOS notification titled Foundry; nothing elsewhere. */
export async function macNotification(
  message: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "darwin") return;
  const quoted = (text: string): string =>
    `"${text
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/[\r\n]+/g, " ")}"`;
  await execBounded(
    "/usr/bin/osascript",
    [
      "-e",
      `display notification ${quoted(message.slice(0, 400))} with title "Foundry"`,
    ],
    { timeoutMs: 5000 },
  );
}
