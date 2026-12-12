import test from "node:test";
import assert from "node:assert/strict";
import { apiReads, fileFailures } from "../scripts/audit-live-reads.mjs";

const reads = apiReads([
  {
    path: "api/area.ts",
    source: `
export function getThing(id: string) { return request("GET", "/api/thing/" + id); }
export function getShared() { return sharedGetJSON("/api/shared"); }
export function getWrapped() { return getThing("x"); }
export function saveThing(input: unknown) { return request("POST", "/api/thing", { body: input }); }
`,
  },
]);
const owned = new Map([["getShared", "area"]]);
const audit = (source) =>
  fileFailures(
    "features/area/use-area.ts",
    `import { getThing, getWrapped, saveThing } from "../../api";\n${source}`,
    reads,
    owned,
  );

test("api reads are the GETs and shared reads of api/, and what calls them", () => {
  assert.deepEqual([...reads].sort(), ["getShared", "getThing", "getWrapped"]);
});

test("a setInterval that reads fails; a clock does not", () => {
  assert.equal(
    audit(
      `useEffect(() => { const t = setInterval(() => void getThing("a"), 3000); }, []);`,
    ).length,
    1,
  );
  assert.equal(
    audit(`const read = () => getWrapped();
useEffect(() => { void read(); const t = window.setInterval(read, 3000); }, []);`)
      .length,
    1,
  );
  assert.deepEqual(
    audit(
      `useEffect(() => { void getThing("a"); const t = window.setInterval(() => setNow(Date.now()), 30_000); }, []);`,
    ),
    [],
  );
});

test("a setInterval calling what the file cannot see into fails in a file that reads", () => {
  assert.equal(
    audit(`export function View({ refresh }) {
  useEffect(() => { void getThing("a"); const t = setInterval(() => void refresh(), 3000); }, [refresh]);
}`).length,
    1,
  );
});

test("a setTimeout loop that reads fails; a debounce or a deferral does not", () => {
  assert.equal(
    audit(`useEffect(() => {
  const tick = async () => { await getThing("a"); timer = setTimeout(tick, 4000); };
  void tick();
}, []);`).length,
    1,
  );
  assert.equal(
    audit(`async function follow() {
  while (!cancelled) { await new Promise((resolve) => setTimeout(resolve, 2000)); await getThing("a"); }
}`).length,
    1,
  );
  assert.equal(
    audit(`useEffect(() => {
  if (!busy) return;
  const timer = setTimeout(() => void getThing("a").then((next) => setBusy(next.busy)), 1500);
}, [busy]);`).length,
    1,
  );
  assert.deepEqual(
    audit(`useEffect(() => {
  const timer = setTimeout(() => void getThing(path).then(setSuggestions), 300);
}, [path]);
const retry = () => setTimeout(() => void retry(), 0);`),
    [],
  );
  assert.deepEqual(
    audit(`useEffect(() => {
  const timer = setTimeout(() => void saveThing(changes).then(() => setChanges(new Map())), 20_000);
}, [changes]);`),
    [],
  );
});

test("importing a read a live resource owns fails", () => {
  const failures = fileFailures(
    "components/x.tsx",
    `import { getShared } from "../api";\nvoid getShared();`,
    reads,
    owned,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /getShared, which live resource "area" reads/);
});
