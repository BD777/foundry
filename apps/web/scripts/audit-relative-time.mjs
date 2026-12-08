// A relative time in a list row, badge or status line is the compact DEV-380
// format (`CompactTime` / `compactWhen`: now, 5min, 3h, 2d, then a date).
// The long form (`relativeWhen`: "3 hours ago") stays only where it is a
// sentence in a detail view; each such file is named here with its reason, and
// the audit fails when a listed file no longer uses it.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative, resolve } from "node:path";

export const detailProse = new Map([
  [
    "components/devices/device-recovery.tsx",
    "the recovery banner's sentence about how long a device has been away",
  ],
  [
    "features/chat/context/chat-account-usage.tsx",
    "hint prose about when a session's usage was observed",
  ],
  [
    "features/external-accounts/authorization-scope-picker.tsx",
    "the sentence of a scope change in the authorization details",
  ],
  [
    "features/external-accounts/device-held-connector.tsx",
    "the alert sentence about an expiring or expired login",
  ],
  [
    "features/personal-agent/items-history.tsx",
    "a timeline field of an item's history beside its absolute time",
  ],
  [
    "features/personal-agent/proposal-card.tsx",
    "the proposal detail sentence about when it expires",
  ],
]);

const home = "lib/time-format.ts";

/** @param {{ path: string, source: string }[]} files paths relative to src/ */
export function relativeTimeFailures(files) {
  const failures = [];
  const used = new Set();
  const lineOf = (source, index) => source.slice(0, index).split("\n").length;
  for (const { path, source } of files) {
    if (/\.tsx?$/.test(path) && !path.startsWith("i18n/") && path !== home) {
      for (const match of source.matchAll(/\brelativeWhen\b/g)) {
        used.add(path);
        if (!detailProse.has(path))
          failures.push(
            `${path}:${lineOf(source, match.index)}: relative times in list rows use compactWhen or CompactTime; the long form is for prose in a detail view (list the file in detailProse with its reason)`,
          );
      }
      for (const match of source.matchAll(/\bRelativeTimeFormat\b/g))
        failures.push(
          `${path}:${lineOf(source, match.index)}: format relative times through lib/time-format`,
        );
    }
    if (path.startsWith("i18n/locales/")) {
      const english = path.startsWith("i18n/locales/en/");
      const long = english ? /\bago\b/i : /(?:分钟|小时|天)前/;
      for (const match of source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g))
        if (long.test(match[2]))
          failures.push(
            `${path}:${lineOf(source, match.index)}: a copy string spells out a relative time; pass the time in as {{when}} from compactWhen`,
          );
    }
  }
  for (const [path, reason] of detailProse)
    if (files.some((file) => file.path === path) && !used.has(path))
      failures.push(
        `${path}: listed in detailProse (${reason}) but no longer uses relativeWhen; remove the entry`,
      );
  return failures;
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory()
      ? walk(path)
      : /\.tsx?$/.test(path)
        ? [path]
        : [];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const src = resolve("src");
  const failures = relativeTimeFailures(
    walk(src).map((file) => ({
      path: relative(src, file),
      source: readFileSync(file, "utf8"),
    })),
  );
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else console.log("Relative-time audit passed (no baseline exemptions).");
}
