import { currentOp } from "./slow-ops.js";

/**
 * Runs tasks one at a time, in the order they are queued. A task that fails
 * rejects only its own promise; the tasks behind it still run. A request op
 * whose task waits behind another records the wait (see slow-ops.ts).
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly line = new QueueLine();

  run<T>(task: () => Promise<T> | T, label?: string): Promise<T> {
    const run = this.tail.then(this.line.enter(task, label));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Settles once every task queued so far has settled. */
  idle(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}

/**
 * A serial queue per key: tasks with the same key run one at a time in
 * order, tasks with different keys run concurrently. A key's queue is
 * dropped once it empties. For a bound on how many keys run at once, use
 * ConcurrentTaskScheduler.
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly lines = new Map<string, QueueLine>();

  run<T>(key: string, task: () => Promise<T> | T, label?: string): Promise<T> {
    let line = this.lines.get(key);
    if (!line) {
      line = new QueueLine(key);
      this.lines.set(key, line);
    }
    const run = (this.tails.get(key) ?? Promise.resolve()).then(
      line.enter(task, label),
    );
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) !== tail) return;
      this.tails.delete(key);
      this.lines.delete(key);
    });
    return run;
  }

  /** Keys with queued or running tasks. */
  get size(): number {
    return this.tails.size;
  }
}

/**
 * Who is ahead in one queue, first the task that runs, so a request op
 * queued behind them can say what it waited for.
 */
class QueueLine {
  private readonly ahead: { label: string }[] = [];

  constructor(private readonly key?: string) {}

  enter<T>(
    task: () => Promise<T> | T,
    label = "another task",
  ): () => Promise<T> {
    const first = this.ahead[0];
    const endWait = first
      ? currentOp()?.begin(
          `queued behind ${first.label}` +
            (this.ahead.length > 1
              ? ` and ${this.ahead.length - 1} more`
              : "") +
            (this.key ? ` (${this.key})` : ""),
        )
      : undefined;
    const own = { label };
    this.ahead.push(own);
    return async () => {
      endWait?.();
      try {
        return await task();
      } finally {
        const index = this.ahead.indexOf(own);
        if (index >= 0) this.ahead.splice(index, 1);
      }
    };
  }
}
