import { execServiceCommand } from "./exec.js";
import type { ExecutionServiceBackend } from "./types.js";

export const linuxExecutionBackend: ExecutionServiceBackend = {
  platform: "linux",
  isSupported: () => Boolean(process.env.XDG_RUNTIME_DIR),

  async launch({ entry, serverURL, paths, env, helpers }) {
    try {
      const loaded = await execServiceCommand("systemctl", [
        "--user",
        "show",
        paths.unit,
        "--property=LoadState",
        "--value",
      ]);
      if (loaded.trim() === "loaded") {
        await execServiceCommand("systemctl", ["--user", "start", paths.unit]);
        return;
      }
    } catch {
      /* no existing registered unit */
    }
    await execServiceCommand("systemd-run", [
      "--user",
      "--quiet",
      "--collect",
      `--unit=${paths.unit}`,
      "--service-type=exec",
      "--property=KillMode=control-group",
      "--property=Restart=on-failure",
      "--property=RestartSec=1s",
      "--property=TimeoutStopSec=10s",
      ...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`),
      process.execPath,
      entry,
      serverURL,
      ...helpers.rootArguments(paths),
    ]);
  },

  async stop(paths, helpers) {
    try {
      await execServiceCommand(
        "systemctl",
        ["--user", "stop", paths.unit],
        20_000,
      );
    } catch (error) {
      if (!/not loaded|not found/.test(String(error))) throw error;
    }
    helpers.clearSocket(paths);
  },
};
