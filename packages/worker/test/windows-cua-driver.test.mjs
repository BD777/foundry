import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
