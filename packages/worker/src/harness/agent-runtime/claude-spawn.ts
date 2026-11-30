import {
  claudeAgentSpawn,
  spawnAgentProcess,
  type AgentProcessContext,
} from "../../platform/process/agent-processes.js";
import { nativeCliInvocation } from "../native/native-invocation.js";

export function nativeClaudeSpawn(
  onStderr?: (data: string) => void,
  force = false,
  context?: AgentProcessContext,
): ReturnType<typeof claudeAgentSpawn> {
  if (process.platform !== "win32")
    return claudeAgentSpawn(onStderr, force, context);
  return ({ command, args, cwd, env, signal }) => {
    const invocation = nativeCliInvocation(command, args, env);
    const child = spawnAgentProcess(
      invocation.command,
      invocation.args,
      {
        cwd,
        env: invocation.env,
        signal,
        stdio: ["pipe", "pipe", onStderr ? "pipe" : "ignore"],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
      context,
    );
    child.stderr?.on("data", (data: Buffer) => onStderr?.(data.toString()));
    return child;
  };
}
