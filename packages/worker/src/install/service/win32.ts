import { foundryStatePath } from "../../platform/state-root.js";
import { readWindowsRuntime } from "../windows-runtime.js";
import {
  installWindowsService,
  readWindowsServiceEnvironment,
  runWindowsTask,
} from "../windows-service.js";
import { daemonLogDir } from "./shared.js";
import type { PlatformServiceManager } from "./types.js";

export const windowsServiceManager: PlatformServiceManager = {
  platform: "win32",

  readEnvironment() {
    return readWindowsServiceEnvironment();
  },

  isInstalled() {
    return runWindowsTask("status").state !== undefined;
  },

  installedVersionLabel() {
    try {
      const directory = readWindowsRuntime(
        foundryStatePath("runtime"),
      )?.current;
      return directory ? directory.split("+")[0] : undefined;
    } catch {
      return undefined;
    }
  },

  install({ host, env, logs, noStart, serviceArgs }) {
    const [cli, ...daemonArgs] = serviceArgs;
    const runtime =
      host.windowsRuntime ??
      (host.cliPath === undefined &&
        readWindowsRuntime(foundryStatePath("runtime")) !== undefined);
    return installWindowsService(
      {
        ...(runtime ? {} : { cli }),
        args: daemonArgs,
        env,
        logs,
      },
      noStart,
    );
  },

  async reinstall(host, { stopDaemonProcess, installService }) {
    runWindowsTask("stop");
    await stopDaemonProcess();
    return installService([], { ...host, keepSettings: true });
  },

  uninstall() {
    const { name } = runWindowsTask("unregister");
    console.log(`Removed Task Scheduler task: ${name}`);
  },

  printStatus() {
    console.log(`Logs: ${daemonLogDir}`);
    const task = runWindowsTask("status");
    console.log(`Service: ${task.state ? task.name : "not installed"}`);
    if (task.state) {
      console.log(
        `Task Scheduler: ${task.state} (last result ${task.lastResult})`,
      );
    }
  },
};
