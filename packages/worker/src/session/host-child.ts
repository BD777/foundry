import { inheritRuntimeLease } from "../harness/agent-runtime/maintenance.js";
/**
 * Session host: runs one workspace session inside a sandbox, started by
 * runWorkspaceSession. Reads the run from its first stdin line, then steer
 * commands; writes events, the native session id and the result as JSON
 * lines on stdout.
 */
import { createInterface } from "node:readline";
import type { AgentSession } from "@bd777/foundry-protocol";
import { signalProcessGroup } from "../platform/process/process-group.js";
import type { AgentProfileLocalConfig } from "../harness/profiles.js";
import { closeAllActiveRuntimes } from "./runner/active-runtimes.js";
import { getSessionRuntimeRunner } from "./runner/runtime-registry.js";
import {
  registerSessionAmbientEnv,
  type SessionAmbientEnv,
} from "./session-ambient.js";
import { steerActiveSession } from "./session-helpers.js";
import type { ManagedSkillRuntime } from "../skills/skill-materializer.js";
import { adoptSessionToolsFolder } from "../skills/session-tools.js";
import { errorMessage } from "../platform/utils.js";

const output = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const lines = createInterface({ input: process.stdin });
const parentPid = process.ppid;
const parentWatch = setInterval(() => {
  if (process.ppid === parentPid) return;
  closeAllActiveRuntimes();
  // This host owns its process group; stop tools as well as the SDK host.
  if (!signalProcessGroup(process.pid, "SIGTERM")) process.exit(1);
}, 1000);
parentWatch.unref();
lines.once("line", async (line) => {
  try {
    const input = JSON.parse(line) as {
      cwd: string;
      session: AgentSession;
      profile: AgentProfileLocalConfig;
      managedSkills?: ManagedSkillRuntime;
      ambient?: SessionAmbientEnv;
      sessionTools?: string;
    };
    inheritRuntimeLease(input.session.provider);
    adoptSessionToolsFolder(input.session.id, input.sessionTools);
    if (input.ambient)
      registerSessionAmbientEnv(input.session.id, input.ambient);
    lines.on("line", (line) => {
      void (async () => {
        let id: string | undefined;
        try {
          const command = JSON.parse(line);
          id = command.id;
          if (command.type !== "steer")
            throw new Error("Unsupported session host command");
          await steerActiveSession(
            input.session.id,
            command.message,
            command.attachments,
            command.steerId,
            command.sentBySessionId,
            command.options,
          );
          output({ type: "steer_result", id });
        } catch (error) {
          output({ type: "steer_result", id, error: errorText(error) });
        }
      })();
    });
    const runner = getSessionRuntimeRunner(input.session.provider);
    const result = await runner.runTurn({
      cwd: input.cwd,
      session: input.session,
      profile: input.profile,
      emit: async (
        label,
        detail,
        level = "info",
        metadata,
        message,
        eventId,
      ) => {
        output({
          type: "event",
          label,
          detail,
          level,
          metadata,
          message,
          eventId,
        });
      },
      emitSetup: async () => output({ type: "setup" }),
      reportNativeSessionId: (nativeSessionId) =>
        output({ type: "native", nativeSessionId }),
      managedSkills: input.managedSkills,
    });
    output({ type: "result", ...result });
  } catch (error) {
    output({ type: "error", error: errorText(error) });
    process.exitCode = 1;
  } finally {
    lines.close();
    closeAllActiveRuntimes();
    process.stdin.destroy();
    // This process owns one execution, not a reusable chat runtime. SDK
    // telemetry/background handles must not keep a completed result running.
    // Flush the protocol before exit; the supervisor reaps remaining tools.
    process.stdout.write("", () => process.exit(process.exitCode ?? 0));
  }
});

/** The error's message; the parent wraps it in an Error of its own. */
function errorText(error: unknown): string {
  return errorMessage(error);
}
