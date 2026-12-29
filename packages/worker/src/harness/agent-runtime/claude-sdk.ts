import { nativeClaudeSpawn } from "./claude-spawn.js";
/** One SDK entry point; every query pins the selected immutable SDK generation. */
import { windowsClaudeBash } from "../native/native-invocation.js";
import { pathToFileURL } from "node:url";
import { acquireRuntime } from "./maintenance.js";
import { runtimeDescriptor } from "./state.js";
import {
  prepareExternalConnection,
  type PreparedExternalConnection,
} from "../external-connection.js";

export const claudeSdkPackage = "@anthropic-ai/claude-agent-sdk";

// Every call on a query waits for it to start, so a start failure (the
// runtime lock, an external connection) reaches each caller: it is the
// query's failure, not the failure of whatever the caller asked for.
const startFailures = new WeakSet<object>();
export function claudeQueryStartFailed(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && startFailures.has(error)
  );
}
/**
 * The updater passes a build that is not active yet, and holds the gate every
 * other query waits for.
 */
export async function loadClaudeSdk({
  sdkEntry,
  runtimeGateHeld,
}: { sdkEntry?: string; runtimeGateHeld?: boolean } = {}): Promise<any> {
  const entry = sdkEntry ?? runtimeDescriptor("claude")?.sdkEntry;
  const sdk = await import(
    entry ? pathToFileURL(entry).href : claudeSdkPackage
  );
  return {
    ...sdk,
    query: (input: any) => {
      let closed = false;
      let iterated = false;
      let release: (() => void) | undefined;
      let query: any;
      let finishing: Promise<void> | undefined;
      let connection: PreparedExternalConnection | undefined;
      const abort = new AbortController();
      const parentSignal = input.options?.abortController?.signal as
        AbortSignal | undefined;
      const abortFromParent = () => abort.abort(parentSignal?.reason);
      parentSignal?.addEventListener("abort", abortFromParent, { once: true });
      if (parentSignal?.aborted) abortFromParent();
      const finish = () =>
        (finishing ??= (async () => {
          parentSignal?.removeEventListener("abort", abortFromParent);
          try {
            await connection?.release();
          } finally {
            release?.();
          }
        })());
      const children: Promise<void>[] = [];
      let disposing: Promise<void> | undefined;
      const spawn =
        input.options?.spawnClaudeCodeProcess ??
        nativeClaudeSpawn(input.options?.stderr, true)!;

      const ready = (async () => {
        try {
          if (!runtimeGateHeld)
            release = await acquireRuntime("claude", abort.signal);
          if (closed) {
            await finish();
            throw new Error("Claude query closed before starting.");
          }
          const { connectionAdapter, onProcessEnvironment, ...options } =
            input.options ?? {};
          if (connectionAdapter) {
            connection = await prepareExternalConnection(connectionAdapter, {
              env: options.env ?? {},
              cwd: options.cwd,
              settings: options.settings,
              signal: abort.signal,
            });
            connection.signal.addEventListener(
              "abort",
              () => abort.abort(connection!.signal.reason),
              { once: true },
            );
            if (connection.signal.aborted)
              abort.abort(connection.signal.reason);
          }
          abort.signal.throwIfAborted();
          const env: NodeJS.ProcessEnv = {
            ...(connection?.env ?? options.env),
            DISABLE_AUTOUPDATER: "1",
          };
          if (process.platform === "win32") {
            const { path } = windowsClaudeBash(env);
            if (path && !env.CLAUDE_CODE_GIT_BASH_PATH)
              env.CLAUDE_CODE_GIT_BASH_PATH = path;
          }
          // The runner learns the environment the process starts with.
          if (typeof onProcessEnvironment === "function")
            onProcessEnvironment(env);
          query = sdk.query({
            ...input,
            options: {
              ...options,
              abortController: abort,
              env,
              spawnClaudeCodeProcess: (
                options: Parameters<
                  NonNullable<ReturnType<typeof nativeClaudeSpawn>>
                >[0],
              ) => {
                const child = spawn(options);
                children.push(
                  new Promise<void>((resolve) =>
                    child.once("close", () => resolve()),
                  ),
                );
                return child;
              },
            },
          });
          return query;
        } catch (error) {
          if (typeof error === "object" && error !== null)
            startFailures.add(error);
          await finish();
          throw error;
        }
      })();
      void ready.catch(() => {});
      const dispose = () => {
        closed = true;
        if (!query) abort.abort();
        query?.close?.();
        disposing ??= (async () => {
          try {
            const resolved = await ready;
            resolved.close?.();
            if (!iterated) {
              try {
                for await (const _ of resolved) {
                }
              } catch {}
            }
            await Promise.all(children);
          } catch {
          } finally {
            await finish();
          }
        })();
        return disposing;
      };

      return new Proxy(
        {},
        {
          get(_target, key) {
            if (key === "then") return undefined;
            if (key === Symbol.asyncIterator)
              return async function* () {
                iterated = true;
                try {
                  yield* await ready;
                } finally {
                  query?.close?.();
                  await Promise.all(children);
                  await finish();
                }
              };
            if (key === "close")
              return () => {
                void dispose();
              };
            if (key === "dispose") return dispose;
            return async (...args: any[]) => {
              const resolved = await ready;
              if (typeof resolved[key] !== "function")
                throw new Error(`Claude SDK does not support ${String(key)}`);
              return resolved[key](...args);
            };
          },
        },
      );
    },
  };
}
