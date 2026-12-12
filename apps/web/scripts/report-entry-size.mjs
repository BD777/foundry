// Reports what the first screen loads: index.html's scripts, their static
// imports and modulepreloads, plus every other chunk, in raw and gzip bytes.
// Usage: node scripts/report-entry-size.mjs [dist]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const dist = process.argv[2] ?? "dist";
const html = readFileSync(join(dist, "index.html"), "utf8");
const size = (file) => {
  const bytes = readFileSync(join(dist, file));
  return { raw: bytes.length, gzip: gzipSync(bytes).length };
};
const attr = (tag, name) => tag.match(new RegExp(`${name}="([^"]+)"`))?.[1];

const first = new Set();
for (const tag of html.match(/<(script|link)\b[^>]*>/g) ?? []) {
  const url = attr(tag, tag.startsWith("<script") ? "src" : "href");
  const isPreload = /rel="modulepreload"/.test(tag);
  const isScript = tag.startsWith("<script");
  const isStyle = /rel="stylesheet"/.test(tag);
  if (url && (isScript || isPreload || isStyle))
    first.add(url.replace(/^\//, ""));
}
// Static imports of the entry chunks, transitively.
const queue = [...first].filter((file) => file.endsWith(".js"));
while (queue.length) {
  const file = queue.pop();
  const code = readFileSync(join(dist, file), "utf8");
  for (const match of code.matchAll(
    /(?:^|[;}\s])(?:import|export)\s*(?:[^"';]*?from\s*)?"\.\/([^"]+\.js)"/g,
  )) {
    const dep = join("assets", match[1]);
    if (!first.has(dep)) {
      first.add(dep);
      queue.push(dep);
    }
  }
}
const rows = (files) =>
  [...files]
    .map((file) => ({ file, ...size(file) }))
    .sort((a, b) => b.gzip - a.gzip);
const print = (title, list) => {
  let raw = 0;
  let gzip = 0;
  console.log(`\n${title}`);
  for (const row of list) {
    raw += row.raw;
    gzip += row.gzip;
    console.log(
      `${String(row.gzip).padStart(9)} gzip ${String(row.raw).padStart(9)} raw  ${row.file}`,
    );
  }
  console.log(
    `${String(gzip).padStart(9)} gzip ${String(raw).padStart(9)} raw  TOTAL`,
  );
};
print(
  "First screen (index.html + static imports + modulepreloads)",
  rows(first),
);
const all = readdirSync(join(dist, "assets"))
  .filter((file) => file.endsWith(".js"))
  .map((file) => `assets/${file}`)
  .filter((file) => !first.has(file));
print("Loaded on demand", rows(all));
