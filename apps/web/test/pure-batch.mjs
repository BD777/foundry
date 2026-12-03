// Loads multiple pure-logic Web test files inside a single Node `--test`
// process so ~100 stateless unit test files do not pay ~100 separate V8 boots.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const files = JSON.parse(process.env.FOUNDRY_WEB_PURE_FILES || "[]");
for (const file of files) {
  await import(pathToFileURL(resolve(file)).href);
}
