import type {
  NativeAccountInspection,
  NativeRuntimeId,
} from "@bd777/foundry-protocol";
import { nativeCli } from "./native-cli.js";
import { inspectNativeAccount } from "./native-inspection.js";

import { NativeAccountChangedError } from "./native-account-changed.js";
export { NativeAccountChangedError };

export const quotaTtlMs = 60_000;
export function createSelectedAccountInspector<
  TRuntime extends string = NativeRuntimeId,
>(
  generationFor: (runtime: TRuntime, profileId?: string) => string | undefined,
  inspect: (
    runtime: TRuntime,
    profileId?: string,
  ) => Promise<NativeAccountInspection>,
) {
  const reads = new Map<
    string,
    {
      promise: Promise<NativeAccountInspection>;
      expires: number;
      pending: boolean;
    }
  >();

  /** Device-local single flight, shared by tabs. Never reuse across a native identity change. */
  return function inspectSelectedAccount(
    runtime: TRuntime,
    expectedGeneration: string,
    refresh = false,
    profileId?: string,
  ): Promise<NativeAccountInspection> {
    const generation = generationFor(runtime, profileId);
    if (!expectedGeneration || generation !== expectedGeneration)
      return Promise.reject(
        new NativeAccountChangedError(
          "The selected account changed. Reload the account selection.",
        ),
      );
    const scope = `${runtime}:${profileId ?? ""}:`;
    const key = `${scope}${generation}`;
    const known = reads.get(key);
    if (known && (known.pending || (!refresh && known.expires > Date.now())))
      return known.promise;
    // Bound old identity retention. In-flight callers keep their own promise.
    for (const old of reads.keys())
      if (old.startsWith(scope) && old !== key) reads.delete(old);
    const entry = {
      promise: Promise.resolve(null as unknown as NativeAccountInspection),
      expires: 0,
      pending: true,
    };
    entry.promise = inspect(runtime, profileId)
      .then((result) => {
        if (
          generationFor(runtime, profileId) !== generation ||
          result.runtimeGeneration !== generation
        )
          throw new NativeAccountChangedError(
            "The selected account changed during this read. Reload the account selection.",
          );
        entry.expires = Date.now() + quotaTtlMs;
        return result;
      })
      .catch((error) => {
        if (reads.get(key) === entry) reads.delete(key);
        throw error;
      })
      .finally(() => {
        entry.pending = false;
      });
    reads.set(key, entry);
    return entry.promise;
  };
}
export const inspectSelectedAccount = createSelectedAccountInspector<
  "claude" | "codex"
>((runtime) => nativeCli(runtime).generation, inspectNativeAccount);
