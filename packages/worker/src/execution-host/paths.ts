import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve, win32 } from "node:path";
import { homedir } from "node:os";
import { foundryStatePath } from "../platform/state-root.js";
import { windowsEnv } from "../platform/windows.js";

let cachedSid: string | undefined;
function executionPipeUserSid(): string {
  if (cachedSid) return cachedSid;
  const root = windowsEnv(process.env, "SystemRoot");
  if (!root || !/^[a-z]:[\\/]/i.test(root))
    throw new Error("Windows SystemRoot must name the Windows installation");
  const result = execFileSync(
    win32.join(root, "System32", "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", timeout: 5000, windowsHide: true },
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(result)?.[1];
  if (!sid) throw new Error("Cannot identify the Windows execution pipe owner");
  return (cachedSid = sid);
}
export function executionHostPaths(
  root = foundryStatePath("execution-host"),
  platform: NodeJS.Platform = process.platform,
  sid?: string,
) {
  const windows = platform === "win32";
  const path = windows ? win32 : { resolve };
  const key = createHash("sha256")
    .update(
      windows
        ? [sid ?? executionPipeUserSid(), win32.resolve(root)]
            .join("\0")
            .toLowerCase()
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
    plist: path.resolve(homedir(), "Library", "LaunchAgents", `${label}.plist`),
  };
}
