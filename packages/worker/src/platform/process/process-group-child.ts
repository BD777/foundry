import { spawn } from "node:child_process";
import { signalProcessGroup } from "./process-group.js";
import type { WindowsJobCommand } from "./windows-job.js";

const arguments_ = process.argv.slice(2);
if (process.platform === "win32" && arguments_[0] === "--windows-job") {
  // There is no command until the owner confirms the launcher is in the job.
  const abandoned = () => process.exit(1);
  process.once("disconnect", abandoned);
  process.once(
    "message",
    ({
      command,
      args,
      verbatim,
      cwd,
      env,
      shell,
      argv0,
    }: WindowsJobCommand) => {
      process.removeListener("disconnect", abandoned);
      try {
        const child = spawn(command, args, {
          stdio: "inherit",
          windowsHide: true,
          cwd,
          env,
          shell,
          argv0,
          windowsVerbatimArguments: verbatim,
        });
        child.once("error", report);
        child.once("exit", (code) => process.exit(code ?? 1));
      } catch (error) {
        report(error as NodeJS.ErrnoException);
      }
    },
  );
} else {
  const explicitParent = arguments_[0] === "--owner";
  const parent = explicitParent ? Number(arguments_[1]) : process.ppid;
  const [command, ...args] = arguments_.slice(explicitParent ? 2 : 0);
  if (!command) throw new Error("Execution command is missing");
  // The owner may die between spawning this guardian and its first instruction.
  // Never mistake launchd/init (the new parent) for the execution owner.
  if (process.ppid !== parent) process.exit(1);
  const child = spawn(command, args, { stdio: "inherit" });
  const watchdog = setInterval(() => {
    if (process.ppid === parent) return;
    if (!signalProcessGroup(process.pid, "SIGKILL")) process.exit(1);
  }, 500);
  watchdog.unref();
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

function report(error: NodeJS.ErrnoException): void {
  if (process.connected) {
    process.send!({ message: error.message, code: error.code }, () =>
      process.exit(127),
    );
  } else {
    process.exit(127);
  }
}
