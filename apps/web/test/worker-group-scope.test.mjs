import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? sources(path)
      : /\.tsx?$/.test(name)
        ? [path]
        : [];
  });
}

test("the Web has no callers for retired model selection routes", () => {
  const callers = sources(new URL("../src", import.meta.url).pathname).filter(
    (file) =>
      /\/api\/(?:worker-groups|(?:workspaces\/[^\n]*\/)?execution-default)/.test(
        readFileSync(file, "utf8"),
      ),
  );
  assert.deepEqual(callers, []);
});
