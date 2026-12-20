import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Whether `path` is inside `root`, not `root` itself. Both are resolved
 * first, and the comparison is by path segment: `/a/bc` is not inside `/a/b`,
 * and a name that merely begins with dots (`/a/..cache`) is inside `/a`.
 */
export function isInside(
  root: string,
  candidate: string,
  paths = path,
): boolean {
  return insidePath(root, candidate, paths) !== undefined;
}

/**
 * Whether `path` is `root` or inside it, for checks where the root itself
 * counts: a sandbox or search root, a process working directory, an ancestor.
 */
export function within(root: string, candidate: string, paths = path): boolean {
  const suffix = paths.relative(root, candidate);
  return suffix === "" || relativeInside(suffix, paths);
}

/** `path` relative to `root` when it is inside it (see isInside). */
export function insidePath(
  root: string,
  candidate: string,
  paths = path,
): string | undefined {
  const suffix = paths.relative(root, candidate);
  return relativeInside(suffix, paths) ? suffix : undefined;
}

/** Whether a `relative()` result names a path strictly inside its base. */
export function relativeInside(suffix: string, paths = path): boolean {
  return (
    suffix !== "" &&
    paths.parse(suffix).root === "" &&
    suffix !== ".." &&
    !suffix.startsWith(`..${paths.sep}`) &&
    (paths.sep !== "\\" || !suffix.startsWith("../"))
  );
}

/** Show home-relative paths on Unix and native paths on Windows. */
export function tildePath(
  candidate: string,
  home = homedir(),
  paths = path,
): string {
  if (paths.sep === "\\") return candidate;
  if (paths.resolve(candidate) === paths.resolve(home)) return "~";
  const suffix = insidePath(home, candidate, paths);
  return suffix === undefined ? candidate : `~${paths.sep}${suffix}`;
}

export function canonical(candidate: string): string {
  if (existsSync(candidate)) return realpathSync(candidate);
  const absolute = path.resolve(candidate);
  const parent = path.dirname(absolute);
  if (parent === absolute) throw new Error(`Cannot resolve ${candidate}`);
  return path.resolve(canonical(parent), path.relative(parent, absolute));
}

/**
 * Whether two paths name the same place. Strings that differ only by a linked
 * parent (`/home/me` → `/data/home/me`) are the same folder; so are bind mounts
 * of one folder, which keep different real paths but share dev:ino.
 */
export function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  if (left === right) return true;
  try {
    if (canonical(left) === canonical(right)) return true;
    const one = statSync(left);
    const two = statSync(right);
    return one.ino !== 0 && one.dev === two.dev && one.ino === two.ino;
  } catch {
    return false;
  }
}

/**
 * `realpathSync` of a path that may not exist: the nearest existing
 * ancestor resolved, the missing steps appended. Other failures (no
 * permission) propagate.
 */
export function realpathThroughMissing(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      return path.join(realpathSync(current), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current)
        throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}
