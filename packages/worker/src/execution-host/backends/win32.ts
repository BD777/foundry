import { resolve } from "node:path";
import {
  runWindowsTask,
  startWindowsBackgroundTask,
} from "../../install/windows-service.js";
import { foundryStateRoot } from "../../platform/state-root.js";
import type { ExecutionServiceBackend } from "./types.js";

export const windowsExecutionBackend: ExecutionServiceBackend = {
  platform: "win32",
  isSupported: () => true,

  async launch({ entry, serverURL, paths, env, helpers }) {
    Object.assign(env, {
      FOUNDRY_STATE_ROOT: foundryStateRoot(),
      ...(process.env.USERPROFILE
        ? { USERPROFILE: process.env.USERPROFILE }
        : {}),
    });
    startWindowsBackgroundTask(
      "Execution Host",
      paths.root,
      [entry, serverURL, ...helpers.rootArguments(paths)],
      env,
      resolve(paths.root, "service.log"),
    );
  },

  async stop(paths, helpers) {
    runWindowsTask("unregister", { role: "Execution Host", root: paths.root });
    await helpers.reclaimExecutionService(
      async () => {},
      resolve(paths.root, "identity.json"),
    );
  },
};
