// `src` uses bundler-style extensionless relative imports. Node's type stripping
// needs explicit specifiers, so tests register this resolver instead of pushing
// test-only import conventions into application code.
//
// Transpiled `.tsx` / `src/api.ts` output is cached on disk by content hash so
// `typescript` is only loaded and invoked on cache misses across all Node test
// worker processes.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const candidateSuffixes = [".ts", ".tsx", "/index.ts", "/index.tsx"];
const cacheDir = join(tmpdir(), "foundry-web-test-tsx-cache-v1");
let tsModulePromise;

function loadTypeScript() {
  if (!tsModulePromise) {
    tsModulePromise = import("typescript").then((mod) => mod.default ?? mod);
  }
  return tsModulePromise;
}

function readCached(key) {
  try {
    return readFileSync(join(cacheDir, `${key}.mjs`), "utf8");
  } catch {
    return null;
  }
}

function writeCached(key, code) {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const target = join(cacheDir, `${key}.mjs`);
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, code, "utf8");
    renameSync(tmp, target);
  } catch {
    // Cache is best-effort; never fail a test run on temp-dir races.
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".css"))
    return {
      format: "module",
      shortCircuit: true,
      source: "export default {};",
    };
  if (url.endsWith(".tsx") || url.endsWith("/src/api.ts")) {
    // Node tests use the API's default configuration; Vite normally supplies
    // import.meta.env. The actual HTTP/SSE implementation still runs.
    const raw = await readFile(new URL(url), "utf8");
    const fileName = fileURLToPath(url);
    const cacheKey = createHash("sha1")
      .update(fileName)
      .update("\0")
      .update(raw)
      .digest("hex");
    const cached = readCached(cacheKey);
    if (cached !== null) {
      return { format: "module", shortCircuit: true, source: cached };
    }
    const source = raw.replaceAll("import.meta.env", "({})");
    const ts = await loadTypeScript();
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
      fileName,
    });
    writeCached(cacheKey, outputText);
    return { format: "module", shortCircuit: true, source: outputText };
  }
  return nextLoad(url, context);
}

export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
    const base = new URL(specifier, context.parentURL).href;
    for (const suffix of candidateSuffixes) {
      if (existsSync(fileURLToPath(new URL(base + suffix)))) {
        return nextResolve(base + suffix, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
