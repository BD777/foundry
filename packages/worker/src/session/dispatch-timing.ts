import { AsyncLocalStorage } from "node:async_hooks";
import {
  daemonMessageTypes,
  type DispatchTimingPoint,
  type DispatchTimingPayload,
  type ModelRequestUsage,
} from "@bd777/foundry-protocol";
import type { ReliableSessionTransport } from "../transport/transport.js";

const traceContext = new AsyncLocalStorage<DispatchTiming>();
const batchSize = 12;
const maxPoints = 128;

/** Best effort, bounded, and independent of the session's durable outbox. */
export class DispatchTiming {
  private points: DispatchTimingPoint[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  nativeVersion?: string;
  private readonly observed = new Set<string>();
  private readonly epoch = Date.now() - performance.now();

  constructor(
    private readonly transport: ReliableSessionTransport,
    private readonly identity: Pick<
      DispatchTimingPayload,
      "sessionId" | "inputId" | "dispatchId" | "workerVersion"
    >,
  ) {}

  run<T>(work: () => T): T {
    return traceContext.run(this, work);
  }

  mark(
    phase: DispatchTimingPoint["phase"],
    options: Omit<DispatchTimingPoint, "phase" | "at"> = {},
    start?: number,
    wallTime?: number,
  ): void {
    if (this.closed || this.points.length >= maxPoints) return;
    const at = wallTime ?? this.epoch + (start ?? performance.now());
    this.points.push({
      phase,
      at: new Date(at).toISOString(),
      ...options,
      ...(start === undefined
        ? {}
        : { durationMs: Math.round(performance.now() - start) }),
    });
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 75);
      this.timer.unref();
    }
  }

  once(
    phase:
      "native.first_output" | "native.first_text" | "native.first_reasoning",
  ): void {
    if (this.observed.has(phase)) return;
    this.observed.add(phase);
    this.mark(phase);
  }

  finish(): void {
    this.closed = true;
    // Let a final batch leave after the caller's normal lifecycle work.
    if (!this.timer && this.points.length) this.flush();
  }

  private flush(): void {
    this.timer = undefined;
    const points = this.points.splice(0, batchSize);
    if (this.points.length) {
      this.timer = setTimeout(() => this.flush(), 75);
      this.timer.unref();
    }
    this.transport.sendBestEffort(daemonMessageTypes.dispatchTiming, {
      ...this.identity,
      nativeVersion: this.nativeVersion,
      sentAt: new Date(this.epoch + performance.now()).toISOString(),
      points,
    });
  }

  usage(request: ModelRequestUsage): void {
    this.mark("model.usage", {
      requestId: request.requestId,
      durationMs: request.requestMs,
      usage: {
        inputTokens: request.inputTokens,
        outputTokens: request.outputTokens,
        cacheReadTokens: request.cacheReadTokens,
        cacheWriteTokens: request.cacheWriteTokens,
        firstDeltaMs: request.firstTokenMs,
        estimated: request.timingEstimated,
      },
    });
  }
}

export function dispatchTiming(): DispatchTiming | undefined {
  return traceContext.getStore();
}
