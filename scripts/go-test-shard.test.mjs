import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRunRegex,
  parseListedTests,
  parseShard,
  selectShard,
} from "./go-test-shard.mjs";

test("parseShard validates 1-based shard specs", () => {
  assert.deepEqual(parseShard("1/2"), { index: 1, total: 2 });
  assert.deepEqual(parseShard("3/3"), { index: 3, total: 3 });
  assert.throws(() => parseShard("0/2"));
  assert.throws(() => parseShard("3/2"));
  assert.throws(() => parseShard("bad"));
});

test("parseListedTests keeps sorted unique Test* names and excludes package summary lines", () => {
  const sample = [
    "TestBeta",
    "TestAlpha",
    "TestMain",
    "TestBeta",
    "ok  \tgithub.com/foundry-dev/foundry/apps/server/internal/httpapi\t0.012s",
    "",
  ].join("\n");
  assert.deepEqual(parseListedTests(sample), ["TestAlpha", "TestBeta"]);
});

test("selectShard produces an exact disjoint partition covering 100% of tests", () => {
  const tests = Array.from(
    { length: 17 },
    (_, i) => `TestCase${String(i).padStart(2, "0")}`,
  );
  for (const total of [1, 2, 3, 4]) {
    const seen = [];
    for (let index = 1; index <= total; index++) {
      const part = selectShard(tests, { index, total });
      seen.push(...part);
    }
    assert.equal(seen.length, tests.length);
    assert.deepEqual([...seen].sort(), tests);
  }
});

test("buildRunRegex anchors exact top-level test names", () => {
  const rx = new RegExp(buildRunRegex(["TestFoo", "TestBar"]));
  assert.equal(rx.test("TestFoo"), true);
  assert.equal(rx.test("TestBar"), true);
  assert.equal(rx.test("TestFooExtra"), false);
  assert.equal(buildRunRegex([]), "^$");
});
