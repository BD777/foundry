import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { gzipSync } from "node:zlib";

register("./bundler-resolve.mjs", import.meta.url);

const { assistantSkillRows, findAssistantSkills } =
  await import("../src/features/personal-agent/assistant-skill-picker.ts");

const native = Array.from({ length: 5 }, (_, i) => ({
  id: `native-${i}`,
  name: i === 0 ? "release-check" : `assistant-skill-${i}`,
}));
const project = (id, name, deviceLabel, offline = false) => ({
  id,
  name,
  deviceLabel,
  offline,
  skills: [{ id: "release", name: "release-check", description: "发布前检查" }],
});
const catalog = {
  workspaceId: "ws_assistant",
  native,
  projects: [
    project("ws_1", "Payments", "lg-gram", true),
    project("ws_2", "Payments", "Mac"),
    project("ws_3", "My Project", "Mac"),
    project("ws_4", "Payments", "Mac"),
    project("ws_5", 'My "Special" Project', "Mac"),
  ],
};

test("uses readable workspace references with device and ID fallbacks", () => {
  const rows = assistantSkillRows(catalog, "This Assistant", "Device offline");
  assert.deepEqual(
    rows.filter((item) => item.insertion).map((item) => item.insertion),
    [
      "@Payments(lg-gram)/release-check",
      "@Payments(ws_2)/release-check",
      '@"My Project"/release-check',
      "@Payments(ws_4)/release-check",
      '@"My \\"Special\\" Project"/release-check',
    ],
  );
  assert.equal(
    rows.find((item) => item.id === "ws_1:release").availability,
    "Device offline",
  );
  assert.equal(rows[0].insertion, undefined);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
});

test("bare slash keeps both scopes and matching searches beyond the visible list", () => {
  const rows = assistantSkillRows(catalog, "This Assistant", "Device offline");
  const recent = ["ws_5:release"];
  const bare = findAssistantSkills(rows, "", recent);
  assert.equal(bare.items.length, 6);
  assert.equal(bare.more, true);
  assert.equal(bare.items[3].id, "ws_5:release");
  assert.equal(findAssistantSkills(rows, "rchk", recent).items.length, 6);
  assert.equal(findAssistantSkills(rows, "发布", recent).items.length, 5);
  assert.deepEqual(
    findAssistantSkills(rows, "lggram", recent).items.map((item) => item.id),
    ["ws_1:release"],
  );
  assert.equal(
    findAssistantSkills(rows, "release-check", recent).items[0].id,
    "ws_5:release",
  );
  assert.equal(
    findAssistantSkills(rows, "", recent, 60).items.length,
    rows.length,
  );
});

test("a 40-workspace fixture keeps the catalog compact and caps rendered results", (context) => {
  const large = {
    ...catalog,
    projects: Array.from({ length: 40 }, (_, i) => ({
      ...project(`ws_${i}`, `Workspace ${i}`, "Mac"),
      skills: Array.from({ length: 30 }, (_, j) => ({
        id: `skill-${j}`,
        name: `project-${j}-report`,
        description: `Create a summary for project ${i} and service ${j}.`,
      })),
    })),
  };
  assert.ok(gzipSync(JSON.stringify(large)).byteLength < 256 * 1024);
  const rows = assistantSkillRows(large, "This Assistant", "Device offline");
  const start = performance.now();
  const result = findAssistantSkills(rows, "report", []);
  const elapsed = performance.now() - start;
  assert.equal(result.items.length, 12);
  assert.equal(result.more, true);
  context.diagnostic(`1,205 rows searched in ${elapsed.toFixed(1)} ms`);
});
