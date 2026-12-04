import { darwinExecutionBackend } from "./darwin.js";
import { linuxExecutionBackend } from "./linux.js";
import type { ExecutionServiceBackend } from "./types.js";
import { windowsExecutionBackend } from "./win32.js";

export { executionLaunchAgent } from "./darwin.js";
export type {
  ExecutionHostPaths,
  ExecutionServiceBackend,
  ExecutionServiceHelpers,
} from "./types.js";

const backends: Partial<Record<NodeJS.Platform, ExecutionServiceBackend>> = {
  darwin: darwinExecutionBackend,
  linux: linuxExecutionBackend,
  win32: windowsExecutionBackend,
};

export function getExecutionServiceBackend(
  platform: NodeJS.Platform = process.platform,
): ExecutionServiceBackend | undefined {
  return backends[platform];
}
