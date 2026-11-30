import { createHash } from "node:crypto";
import { resolve, win32 } from "node:path";
import { homedir } from "node:os";
import { foundryStatePath } from "../platform/state-root.js";
export function executionHostPaths(
  root = foundryStatePath("execution-host"),
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
) {
  const windows = platform === "win32";
  const path = windows ? win32 : { resolve };
  const key = createHash("sha256")
    .update(
      windows
        ? [win32.resolve(home), win32.resolve(root)].join("\0").toLowerCase()
        : root,
    )
    .digest("hex")
    .slice(0, windows ? 32 : 16);
  const label = `app.foundry.execution.${key}`;
  const socketRoot =
    platform === "darwin" &&
    Buffer.byteLength(resolve(root, "control.sock")) > 100
      ? `/tmp/foundry-exec-${process.getuid?.() ?? "user"}-${key}`
      : root;
  return {
    root,
    socketRoot,
    socket: windows
      ? `\\\\.\\pipe\\foundry-execution-${key}`
      : resolve(socketRoot, "control.sock"),
    token: path.resolve(root, "token"),
    windows,
    unit: `foundry-execution-${key}.service`,
    label,
    plist: path.resolve(home, "Library", "LaunchAgents", `${label}.plist`),
  };
}
