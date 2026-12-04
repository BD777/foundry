import type { executionHostPaths } from "../paths.js";

export type ExecutionHostPaths = ReturnType<typeof executionHostPaths>;

export interface ExecutionServiceHelpers {
  rootArguments(paths: ExecutionHostPaths): string[];
  clearSocket(paths: ExecutionHostPaths): void;
  reclaimExecutionService(
    stop: () => Promise<void>,
    identityPath: string,
  ): Promise<void>;
}

export interface ExecutionServiceBackend {
  readonly platform: NodeJS.Platform;
  isSupported(): boolean;
  launch(input: {
    entry: string;
    serverURL: string;
    paths: ExecutionHostPaths;
    env: Record<string, string>;
    helpers: ExecutionServiceHelpers;
  }): Promise<void>;
  stop(
    paths: ExecutionHostPaths,
    helpers: ExecutionServiceHelpers,
  ): Promise<void>;
}
