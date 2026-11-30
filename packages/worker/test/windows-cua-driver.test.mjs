import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowsWindowAccess } from "../dist/resources/cua-driver-windows.js";
import test from "node:test";
import { WindowsWindowScope } from "../dist/resources/providers/windows-window-scope.js";
import {
  mapComputerUseAction,
  convertToolResult,
} from "../dist/resources/providers/cua-driver.js";
import { ProviderError } from "../dist/resources/provider.js";

const fixture = JSON.parse(
  await readFile(
    new URL("./fixtures/cua-driver-windows-0.69.2.json", import.meta.url),
  ),
);
const selected = {
  pid: 42,
  window_id: 123456,
  processName: "notepad",
  started: "12345",
  thread: 71,
};
const signal = new AbortController().signal;

function harness() {
  let current = selected;
  const calls = [];
  const scope = new WindowsWindowScope(
    {},
    async (tool, args) => {
      calls.push([tool, args]);
      if (tool === "list_windows") return structuredClone(fixture.listWindows);
      if (tool === "get_window_state") {
        if (args.include_accessibility_tree)
          assert.equal(args.tree_format, "elements");
        return structuredClone(
          args.include_screenshot ? fixture.capture : fixture.tree,
        );
      }
      return { structuredContent: { effect: "confirmed" } };
    },
    async () => {
      if (current instanceof Error) throw current;
      return current;
    },
  );
  return {
    calls,
    set window(value) {
      current = value;
    },
    async invoke(action) {
      const prepared = await scope.prepare(action, signal);
      const mapped = mapComputerUseAction(prepared);
      return mapped.kind === "select"
        ? scope.select(mapped.args, signal)
        : scope.invoke(prepared, mapped.tool, mapped.args, signal);
    },
  };
}

test("Windows Cua exposes only the approved HWND and binds clicks to the capture", async () => {
  const driver = harness();
  const list = await driver.invoke({ op: "list_windows" });
  assert.deepEqual(
    list.structuredContent.windows.map((w) => w.window_id),
    [123456],
  );
  assert.equal(list.content, undefined);
  await assert.rejects(driver.invoke({ op: "screenshot" }), {
    code: "target_required",
  });
  const scope = await driver.invoke({
    op: "select_window",
    args: { pid: 42, window_id: 123456 },
  });
  assert.equal(
    scope.structuredContent.foundry_window_scope.process_name,
    "notepad",
  );
  const raw = await driver.invoke({ op: "screenshot" });
  const image = await convertToolResult(
    "screenshot",
    raw,
    async (data, mimeType) => ({ data, mimeType }),
  );
  const frame = image.images[0];
  assert.equal(frame.width, 1);
  assert.equal(frame.height, 1);
  assert.match(frame.frameId, /^frame_/);
  await driver.invoke({
    op: "click",
    args: { x: 0, y: 0, frame_id: frame.frameId },
  });
  assert.deepEqual(driver.calls.at(-1), [
    "click",
    {
      pid: 42,
      window_id: 123456,
      x: 0,
      y: 0,
      capture_id: "capture-fixture",
      delivery_mode: "background",
    },
  ]);
  await assert.rejects(
    driver.invoke({
      op: "click",
      args: { x: 0, y: 0, frame_id: frame.frameId },
    }),
    { code: "stale_frame" },
  );
});

test("Windows Cua refuses foreground, stale identity and unobserved element targets", async () => {
  const driver = harness();
  await assert.rejects(driver.invoke({ op: "activate_window" }), {
    code: "backend_unsupported",
  });
  await assert.rejects(
    driver.invoke({ op: "screenshot", args: { scope: "desktop" } }),
    { code: "backend_unsupported" },
  );
  await assert.rejects(
    driver.invoke({
      op: "select_window",
      args: { pid: 42, window_id: 123457 },
    }),
    { code: "window_not_approved" },
  );
  await driver.invoke({
    op: "select_window",
    args: { pid: 42, window_id: 123456 },
  });
  await assert.rejects(
    driver.invoke({
      op: "click",
      args: { element_token: "s00000001:0", delivery_mode: "foreground" },
    }),
    { code: "backend_unsupported" },
  );
  await assert.rejects(
    driver.invoke({
      op: "type_text",
      args: { text: "fixture", element_token: "s00000001:99" },
    }),
    { code: "stale_element_token" },
  );
  const text = { text: "fixture", element_token: "s00000001:0" };
  await driver.invoke({ op: "type_text", args: text });
  assert.deepEqual(driver.calls.at(-1), [
    "type_text",
    { ...text, pid: 42, window_id: 123456, delivery_mode: "background" },
  ]);
  driver.window = new ProviderError("screen_locked", "Fixture locked");
  await assert.rejects(driver.invoke({ op: "screenshot" }), {
    code: "screen_locked",
  });
  driver.window = { ...selected, started: "12346" };
  await assert.rejects(driver.invoke({ op: "screenshot" }), {
    code: "target_required",
  });
  assert.equal(driver.calls.length, 2);
});

async function windowAccessFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "foundry-window-access-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const candidate = { ...selected, title: "Notes — 测试" };
  let answer;
  const prompted = Promise.withResolvers();
  let listed = false;
  const platform = {
    check() {},
    home: () => home,
    list: async () => {
      // Separate PowerShell processes may serialize fields in different orders.
      const data = listed
        ? Object.fromEntries(Object.entries(candidate).reverse())
        : candidate;
      listed = true;
      return [data];
    },
    probe: async (windowId, signal, confirm, capture, expected) => {
      assert.equal(windowId, selected.window_id);
      if (confirm) {
        assert.deepEqual(expected, candidate);
        prompted.resolve();
        await answer?.(signal);
      }
      signal.throwIfAborted();
      return candidate;
    },
  };
  const access = new WindowsWindowAccess(platform);
  return {
    access,
    candidate,
    prompted: prompted.promise,
    approval: () =>
      readFile(join(home, "approved-window.json"), "utf8").then(JSON.parse),
    decide(callback) {
      answer = callback;
    },
  };
}

test("Windows window choices map to title and app with opaque IDs only", async (t) => {
  const { access, approval } = await windowAccessFixture(t);
  const { windows } = await access.list();
  assert.deepEqual(windows, [
    { id: windows[0].id, title: "Notes — 测试", app: "notepad" },
  ]);
  assert.match(windows[0].id, /^[a-f0-9-]{36}$/);
  assert.deepEqual((await access.list()).windows, windows);
  await assert.rejects(access.request(String(selected.window_id)), {
    code: "target_changed",
  });
  await assert.rejects(approval(), { code: "ENOENT" });
});

test("Windows approval persists only after the local prompt allows, and can be revoked", async (t) => {
  const { access, decide, approval, prompted } = await windowAccessFixture(t);
  const decision = Promise.withResolvers();
  decide(() => decision.promise);
  const {
    windows: [window],
  } = await access.list();
  const requesting = access.request(window.id);
  await prompted;
  await assert.rejects(approval(), { code: "ENOENT" });
  await assert.rejects(access.request(window.id), {
    code: "approval_in_progress",
  });
  decision.resolve();
  await requesting;
  assert.deepEqual(await approval(), selected);
  await access.revoke();
  await assert.rejects(approval(), { code: "ENOENT" });
  await assert.rejects(access.request(window.id), { code: "target_changed" });
});

for (const code of [
  "approval_declined",
  "approval_timeout",
  "target_elevated",
  "screen_locked",
  "console_unavailable",
]) {
  test(`Windows window approval leaves no grant on ${code}`, async (t) => {
    const { access, decide, approval } = await windowAccessFixture(t);
    decide(() => {
      throw new ProviderError(code, code);
    });
    const {
      windows: [window],
    } = await access.list();
    await assert.rejects(access.request(window.id), { code });
    await assert.rejects(approval(), { code: "ENOENT" });
  });
}

test("Windows window revocation invalidates a pending prompt", async (t) => {
  const { access, decide, approval, prompted } = await windowAccessFixture(t);
  const decision = Promise.withResolvers();
  decide(() => decision.promise);
  const {
    windows: [window],
  } = await access.list();
  const requesting = access.request(window.id);
  await prompted;
  await access.revoke();
  decision.resolve();
  await assert.rejects(requesting, { name: "AbortError" });
  await assert.rejects(approval(), { code: "ENOENT" });
});
