import type { SpawnOptions } from "node:child_process";
import { win32 } from "node:path";
import {
  findOnPath,
  isExecutableFile,
} from "../../platform/executable-path.js";
import {
  isWindowsShim,
  windowsEnv,
  windowsShimInvocation,
} from "../../platform/windows.js";

export function nativeCliInvocation(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  platform = process.platform,
  isFile = (path: string) => isExecutableFile(path, platform),
): { command: string; args: string[] } & Pick<
  SpawnOptions,
  "env" | "windowsVerbatimArguments"
> {
  if (platform !== "win32") return { command, args, env };
  const resolved = findOnPath(command, env, platform, isFile) ?? command;
  if (!isWindowsShim(resolved)) return { command: resolved, args, env };

  // npm's forwarding shim lives beside node_modules on Windows. Invoke the
  // installed entry point directly when present (no cmd line-length limit).
  const bin = win32.dirname(resolved);
  const name = win32
    .basename(resolved)
    .toLowerCase()
    .replace(/\.(cmd|bat)$/, "");
  if (name === "codex" || name === "claude") {
    const pkgName =
      name === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
    // Support both global npm layout (<prefix>/codex.cmd -> <prefix>/node_modules/<pkg>)
    // and local --prefix layout (<prefix>/node_modules/.bin/codex.cmd -> <prefix>/node_modules/<pkg>).
    const packageDirs = [
      ...(win32.basename(bin).toLowerCase() === ".bin"
        ? [win32.join(win32.dirname(bin), pkgName)]
        : []),
      win32.join(bin, "node_modules", pkgName),
    ];
    for (const packageDir of packageDirs) {
      const nativeClaude = win32.join(packageDir, "bin", "claude.exe");
      if (name === "claude" && isFile(nativeClaude))
        return { command: nativeClaude, args, env };
      const entry = win32.join(
        packageDir,
        name === "codex" ? "bin/codex.js" : "cli.js",
      );
      if (isFile(entry))
        return { command: process.execPath, args: [entry, ...args], env };
    }
  }
  return windowsShimInvocation(resolved, args, env);
}

export function windowsClaudeBash(
  env: NodeJS.ProcessEnv = process.env,
  isFile = (path: string) => isExecutableFile(path, "win32"),
): { path?: string; note?: string } {
  const override = windowsEnv(env, "CLAUDE_CODE_GIT_BASH_PATH")?.trim();
  if (override) {
    return isFile(override)
      ? { path: override }
      : {
          note: "Claude Code Bash is unavailable. Set CLAUDE_CODE_GIT_BASH_PATH to an existing Git for Windows bash.exe.",
        };
  }
  const git = findOnPath("git.exe", env, "win32", isFile);
  const gitRoots = [
    ...(git ? [win32.dirname(win32.dirname(git))] : []),
    ...["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].flatMap((key) => {
      const root = windowsEnv(env, key);
      return root
        ? [win32.join(root, key === "LOCALAPPDATA" ? "Programs/Git" : "Git")]
        : [];
    }),
  ];
  const path = gitRoots
    .map((root) => win32.join(root, "bin", "bash.exe"))
    .find(isFile);
  return path
    ? { path }
    : {
        note: "Claude Code Bash is unavailable. Install Git for Windows (winget install Git.Git), or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe.",
      };
}
