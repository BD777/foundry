import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  workerAppExecutable,
  workerLauncherPath,
} from "../../install/mac-worker-app.js";
import {
  processIdentity,
  reapLeftoverAgentProcesses,
} from "../../platform/process/agent-processes.js";
import { writeFileAtomic } from "../../platform/storage.js";
import { execServiceCommand } from "./exec.js";
import type { ExecutionServiceBackend } from "./types.js";

const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function executionLaunchAgent(input: {
  label: string;
  command: string[];
  env: Record<string, string>;
  root: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>
<key>Label</key><string>${xml(input.label)}</string>
<key>ProgramArguments</key><array>${input.command.map((v) => `<string>${xml(v)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(input.env)
    .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("")}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>2</integer><key>ExitTimeOut</key><integer>10</integer>
<key>AbandonProcessGroup</key><false/>
<key>WorkingDirectory</key><string>${xml(input.root)}</string>
<key>StandardOutPath</key><string>${xml(resolve(input.root, "service.out.log"))}</string>
<key>StandardErrorPath</key><string>${xml(resolve(input.root, "service.err.log"))}</string>
</dict></plist>\n`;
}

let warnedDirectLaunch = false;
function warnDirectLaunch(): void {
  if (warnedDirectLaunch) return;
  warnedDirectLaunch = true;
  console.error(
    "Execution host starts without the Foundry app launcher (the installed launcher is older than host rollover): macOS privacy grants made to Foundry do not apply to it. Run `foundry-worker update` or `install` to rewrite the launcher.",
  );
}

export const darwinExecutionBackend: ExecutionServiceBackend = {
  platform: "darwin",
  isSupported: () => true,

  async launch({ entry, serverURL, paths, env, helpers }) {
    const domain = `gui/${process.getuid!()}`;
    try {
      await execServiceCommand("/bin/launchctl", [
        "print",
        `${domain}/${paths.label}`,
      ]);
      return;
    } catch {}
    const rootArgs = helpers.rootArguments(paths);
    let args = [process.execPath, entry, serverURL, ...rootArgs];
    if (
      existsSync(workerAppExecutable()) &&
      existsSync(workerLauncherPath()) &&
      readFileSync(workerLauncherPath(), "utf8").includes(
        "FOUNDRY_EXECUTION_ENTRY",
      ) &&
      (!rootArgs.length ||
        readFileSync(workerLauncherPath(), "utf8").includes(
          "FOUNDRY_EXECUTION_ROOT",
        ))
    ) {
      args = [workerAppExecutable()];
      Object.assign(env, {
        FOUNDRY_SERVICE_ROLE: "execution",
        FOUNDRY_EXECUTION_NODE: process.execPath,
        FOUNDRY_EXECUTION_ENTRY: entry,
        FOUNDRY_EXECUTION_SERVER: serverURL,
        ...(rootArgs[0] ? { FOUNDRY_EXECUTION_ROOT: rootArgs[0] } : {}),
      });
    }
    if (
      args[0] === process.execPath &&
      rootArgs.length &&
      existsSync(workerAppExecutable())
    ) {
      warnDirectLaunch();
    }
    writeFileAtomic(
      paths.plist,
      executionLaunchAgent({
        label: paths.label,
        command: args,
        env,
        root: paths.root,
      }),
      { directoryMode: 0o755, hardenParent: false },
    );
    await execServiceCommand("/bin/launchctl", [
      "enable",
      `${domain}/${paths.label}`,
    ]);
    await execServiceCommand("/bin/launchctl", [
      "bootstrap",
      domain,
      paths.plist,
    ]);
  },

  async stop(paths, helpers) {
    let identity: { pid: number; startTime: string } | undefined;
    try {
      identity = JSON.parse(
        readFileSync(resolve(paths.root, "identity.json"), "utf8"),
      );
    } catch {}
    const target = `gui/${process.getuid!()}/${paths.label}`;
    try {
      await execServiceCommand("/bin/launchctl", ["bootout", target], 20_000);
    } catch (error) {
      let exists = false;
      try {
        await execServiceCommand("/bin/launchctl", ["print", target]);
        exists = true;
      } catch {}
      if (exists) throw error;
    }
    if (
      identity &&
      processIdentity(identity.pid)?.startTime === identity.startTime
    ) {
      process.kill(identity.pid, "SIGTERM");
      for (
        let i = 0;
        i < 40 &&
        processIdentity(identity.pid)?.startTime === identity.startTime;
        i++
      )
        await new Promise((r) => setTimeout(r, 100));
      if (processIdentity(identity.pid)?.startTime === identity.startTime)
        process.kill(identity.pid, "SIGKILL");
    }
    await reapLeftoverAgentProcesses();
    try {
      unlinkSync(paths.plist);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    helpers.clearSocket(paths);
  },
};
