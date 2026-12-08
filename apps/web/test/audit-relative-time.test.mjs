import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
  detailProse,
  relativeTimeFailures,
} from "../scripts/audit-relative-time.mjs";

const audit = (...files) =>
  relativeTimeFailures(files.map(([path, source]) => ({ path, source })));

test("a list row that formats its time in the long form fails the audit (DEV-397b)", () => {
  const failures = audit([
    "features/profiles/model-guides-section.tsx",
    `import { relativeWhen } from "../../lib/time-format";\nconst when = relativeWhen(guide.updatedAt);`,
  ]);
  assert.equal(failures.length, 2);
  assert.match(
    failures[0],
    /model-guides-section\.tsx:1: relative times in list rows use compactWhen/,
  );
  assert.deepEqual(
    audit([
      "features/profiles/model-guides-section.tsx",
      `const when = compactWhen(guide.updatedAt);`,
    ]),
    [],
  );
});

test("the long form is allowed only in a listed detail view, and a stale entry fails", () => {
  const [path] = [...detailProse.keys()];
  assert.deepEqual(audit([path, `const long = relativeWhen(at);`]), []);
  assert.match(
    audit([path, `const age = compactWhen(at);`])[0],
    /no longer uses relativeWhen/,
  );
  assert.deepEqual(
    audit(["lib/time-format.ts", `export function relativeWhen() {}`]),
    [],
  );
});

test("another relative-time formatter, or copy that spells one out, fails", () => {
  assert.match(
    audit(["features/x/row.tsx", `new Intl.RelativeTimeFormat("en")`])[0],
    /through lib\/time-format/,
  );
  assert.match(
    audit(["i18n/locales/en/x.ts", `  updated: "Updated 3 hours ago",`])[0],
    /spells out a relative time/,
  );
  assert.match(
    audit(["i18n/locales/zh-CN/x.ts", `  updated: "3小时前更新",`])[0],
    /spells out a relative time/,
  );
  assert.deepEqual(
    audit(
      ["i18n/locales/en/x.ts", `  updated: "Updated {{when}}",`],
      ["i18n/locales/zh-CN/x.ts", `  valid: "{{time}} 前有效",`],
    ),
    [],
  );
});

test("the Web source passes", () => {
  const src = resolve("src");
  const walk = (directory) =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = resolve(directory, entry.name);
      return entry.isDirectory()
        ? walk(path)
        : /\.tsx?$/.test(path)
          ? [path]
          : [];
    });
  const files = walk(src).map((file) => ({
    path: relative(src, file),
    source: readFileSync(file, "utf8"),
  }));
  assert.deepEqual(relativeTimeFailures(files), []);
});
