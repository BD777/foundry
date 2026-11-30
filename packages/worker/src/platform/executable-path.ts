import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import { splitPathList } from "./path-list.js";
import { windowsEnv } from "./windows.js";

/**
 * The program's path on PATH (with PATHEXT on Windows), or undefined: a
 * file check, so looking for a tool that is not there starts nothing.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = (path) =>
    isExecutableFile(path, platform),
): string | undefined {
  if (platform === "win32") return findWindowsProgram(name, env, isFile);
  const directories = isAbsolute(name)
    ? [""]
    : (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = directory ? join(directory, name) : name;
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

function findWindowsProgram(
  name: string,
  env: NodeJS.ProcessEnv,
  isFile: (path: string) => boolean,
): string | undefined {
  const extensions = splitPathList(
    windowsEnv(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD",
    "win32",
  )
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => /^\.[a-z0-9]+$/i.test(extension));
  const suffix = win32.extname(name).toLowerCase();
  const candidates =
    extensions.includes(suffix) || /^\.(com|exe|cmd|bat)$/.test(suffix)
      ? [name]
      : extensions.map((extension) => name + extension);
  const directories = /[\\/:]/.test(name)
    ? [""]
    : splitPathList(windowsEnv(env, "PATH"), "win32").map((entry) =>
        entry.replace(/^"|"$/g, ""),
      );
  for (const directory of directories)
    for (const basename of candidates) {
      const candidate = directory
        ? win32.resolve(directory, basename)
        : win32.resolve(basename);
      if (isFile(candidate)) return candidate;
    }
  return undefined;
}

export function isExecutableFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
