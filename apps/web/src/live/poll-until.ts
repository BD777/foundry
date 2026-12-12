// A one-shot operation's read, repeated until it answers (a connector install
// the device is still finishing). Unlike a live resource it has no entry or
// subscribers: it is one promise, so a caller outside React can await it.

export interface ReadUntilOptions {
  intervalMs: number;
  /** Whether a failure means "not yet" (read again) rather than final. */
  retry(cause: unknown): boolean;
}

/** Runs `read` until it answers; a failure `retry` accepts waits and reads again. */
export async function readUntil<T>(
  read: () => Promise<T>,
  { intervalMs, retry }: ReadUntilOptions,
): Promise<T> {
  for (;;) {
    try {
      return await read();
    } catch (cause) {
      if (!retry(cause)) throw cause;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
