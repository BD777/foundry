import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDetector } from "../dist/resources/detector.js";
import { cuaDriverWindowsDetector } from "../dist/resources/detectors/computer-use-windows-cua-driver.js";
import { installResourceBackend } from "../dist/resources/install.js";
import {
  probeWindowsWindow,
  windowsCuaBinary,
  windowsCuaHome,
  windowsCuaPowerShell,
} from "../dist/resources/cua-driver-windows.js";
import { cuaDriverEnv } from "../dist/resources/cua-driver-host.js";
import { createCuaDriverProvider } from "../dist/resources/providers/cua-driver.js";
import { windowsJpegEncoder } from "../dist/resources/providers/windows-image-encoder.js";
import { McpStdioClient } from "../dist/resources/providers/mcp-stdio.js";

assert.equal(process.platform, "win32");
const temp = await mkdtemp(join(tmpdir(), "foundry-cua-ci-"));
const env = { ...process.env, LOCALAPPDATA: temp };
const record = process.env.FOUNDRY_CUA_SMOKE_RECORD;
const evidence = {};
const title = "Foundry CUA CI fixture";
let driver, provider, windowProcess;

try {
  const installed = await installResourceBackend(
    { backend: "cua-driver" },
    { env, missing: async () => [] },
  );
  assert.equal(installed.ok, true, installed.error);
  assert.match(installed.output, /verified SHA-256, Sigstore and Authenticode/);
  console.log(installed.output);
  evidence.install = installed.output;

  driver = new McpStdioClient({
    command: windowsCuaBinary(env),
    args: ["mcp", "--direct"],
    env: cuaDriverEnv(env),
  });
  await driver.start(20_000);
  assert.equal(typeof driver.initialization?.protocolVersion, "string");
  evidence.initialize = driver.initialization;
  evidence.tools = [
    "list_windows",
    "get_window_state",
    "click",
    "type_text",
  ].map((name) => {
    const tool = driver.tools.get(name);
    assert.ok(tool?.inputSchema, `MCP did not publish ${name}`);
    return tool;
  });
  for (const field of [
    "pid",
    "window_id",
    "include_screenshot",
    "max_image_dimension",
  ])
    assert.ok(
      driver.tools.get("get_window_state").inputSchema.properties[field],
    );
  assert.ok(driver.tools.get("click").inputSchema.properties.capture_id);
  console.log("MCP initialized and published the expected Windows schemas.");

  const [command, args] = windowsCuaPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = 'Foundry CUA CI fixture'
$form.ClientSize = New-Object Drawing.Size 400,240
$edit = New-Object Windows.Forms.TextBox
$edit.AccessibleName = 'Foundry test input'
$edit.Location = New-Object Drawing.Point 20,20
$edit.Width = 300
$edit.Add_TextChanged({ [IO.File]::WriteAllText($env:FOUNDRY_CUA_EFFECT, $edit.Text) })
$form.Controls.Add($edit)
$form.Add_Shown({ [IO.File]::WriteAllText($env:FOUNDRY_CUA_HWND, $form.Handle.ToInt64().ToString()) })
[Windows.Forms.Application]::Run($form)
`);
  const hwndFile = join(temp, "hwnd");
  const effectFile = join(temp, "effect");
  windowProcess = spawn(
    command,
    [...args.slice(0, 2), "-Sta", ...args.slice(2)],
    {
      env: {
        ...env,
        FOUNDRY_CUA_HWND: hwndFile,
        FOUNDRY_CUA_EFFECT: effectFile,
      },
      // SW_HIDE can suppress the WinForms fixture's first ShowWindow call.
      windowsHide: false,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let windowError = "";
  windowProcess.stderr.on("data", (chunk) => {
    windowError += chunk;
  });
  let hwnd;
  for (
    let i = 0;
    i < 50 && hwnd === undefined && windowProcess.exitCode === null;
    i++
  ) {
    hwnd = await readFile(hwndFile, "utf8").then(Number, () => undefined);
    if (hwnd === undefined) await delay(200);
  }

  const listed = await driver.callTool(
    "list_windows",
    { pid: windowProcess.pid },
    15_000,
  );
  const window = listed.structuredContent?.windows?.find(
    (row) => row.title === title && row.window_id === hwnd,
  );
  evidence.listWindows = {
    isError: listed.isError,
    fixture: window,
    count: listed.structuredContent?.windows?.length,
  };
  let live;
  let stage = "desktop readiness";
  let started = performance.now();
  try {
    await probeWindowsWindow();
    console.log(
      `Windows ${stage} verified in ${Math.round(performance.now() - started)} ms.`,
    );
    if (hwnd) {
      stage = "fixture window";
      started = performance.now();
      live = await probeWindowsWindow(hwnd);
    }
  } catch (error) {
    const durationMs = Math.round(performance.now() - started);
    evidence.desktop = {
      stage,
      durationMs,
      code: error.code,
      message: error.message,
    };
    console.log(
      `Windows ${stage} probe (${durationMs} ms): ${error.code}: ${error.message}`,
    );
    if (
      !["console_unavailable", "screen_locked", "worker_elevated"].includes(
        error.code,
      )
    )
      throw error;
  }
  if (!window) {
    assert.ok(
      evidence.desktop,
      `Interactive desktop detected but fixture not found: ${windowError}`,
    );
    evidence.fixture = {
      hwnd,
      error: windowError,
      listing: listed.content?.find((block) => block.type === "text")?.text,
    };
    console.log(
      `Windows fixture unavailable: hwnd=${hwnd}, matching window=${Boolean(window)}, ${windowError}`,
    );
  }
  if (hwnd) {
    const shot = await driver.callTool(
      "get_window_state",
      {
        pid: windowProcess.pid,
        window_id: hwnd,
        include_accessibility_tree: true,
        tree_format: "elements",
        include_screenshot: true,
        max_image_dimension: 640,
      },
      20_000,
    );
    const image = shot.content?.find((item) => item.type === "image");
    const state = shot.structuredContent;
    evidence.windowState = {
      isError: shot.isError,
      structured: state,
      error:
        !image && shot.content?.find((block) => block.type === "text")?.text,
      image: image && {
        type: image.type,
        mimeType: image.mimeType,
        base64Length: image.data.length,
      },
    };
    if (shot.isError || !image || !state?.capture_id) {
      assert.ok(evidence.desktop, JSON.stringify(evidence.windowState));
      console.log(
        `Window capture unavailable: ${evidence.windowState.error || JSON.stringify(state)}`,
      );
    } else {
      console.log(
        `Captured test window at ${state.screenshot_width}×${state.screenshot_height}.`,
      );
      const jpeg = await windowsJpegEncoder(
        Buffer.from(image.data, "base64"),
        image.mimeType,
      );
      assert.equal(jpeg.mimeType, "image/jpeg");
      assert.equal(jpeg.data.readUInt16BE(0), 0xffd8);
      evidence.jpeg = { mimeType: jpeg.mimeType, bytes: jpeg.data.length };
      console.log(
        "The Windows Worker encoder converted the fixture PNG to JPEG.",
      );
    }

    if (live) {
      // Provision synthetic local approval without requiring a person to click
      // a modal on the hosted runner. The real approval dialog is a PC check.
      const home = windowsCuaHome(env);
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "approved-window.json"), JSON.stringify(live));
      const detected = await runDetector(cuaDriverWindowsDetector, { env });
      assert.equal(
        detected.instances[0]?.readiness.ready,
        true,
        JSON.stringify(detected),
      );
      provider = await createCuaDriverProvider({ env }).open(
        "computer_use/windows/desktop",
        { id: "smoke", generation: 1 },
      );
      const signal = new AbortController().signal;
      const invoke = (op, args) => provider.invoke({ op, args }, signal);
      assert.equal((await invoke("list_windows")).ok, true);
      assert.equal(
        (await invoke("select_window", { pid: live.pid, window_id: hwnd })).ok,
        true,
      );
      const encoded = await invoke("screenshot");
      assert.equal(
        encoded.images?.[0].mimeType,
        "image/jpeg",
        JSON.stringify(encoded).slice(0, 1000),
      );
      const tree = await invoke("get_ui_tree");
      assert.equal(tree.ok, true, tree.error);
      const treeJSON = JSON.parse(tree.text.split("\n").at(-1));
      const edit = treeJSON.elements.find(
        (element) => element.label === "Foundry test input",
      );
      assert.ok(
        edit?.element_token,
        "Test edit control did not expose an element token.",
      );
      const text = await invoke("type_text", {
        element_token: edit.element_token,
        text: "Foundry smoke input",
      });
      evidence.background = text;
      assert.equal(text.ok, true, text.error);
      assert.equal(await readFile(effectFile, "utf8"), "Foundry smoke input");
      console.log(
        "Foundry backend produced a JPEG and verified background typing by reading the fixture value.",
      );
    } else {
      console.log(
        "The Foundry provider requires a normal interactive user session.",
      );
      // On an elevated hosted runner, test the upstream background path
      // against the disposable form. Foundry itself still refuses this token.
      const edit = state?.elements?.find(
        (element) => element.label === "Foundry test input",
      );
      if (evidence.desktop?.code === "worker_elevated" && edit?.element_token) {
        const text = await driver.callTool(
          "type_text",
          {
            pid: windowProcess.pid,
            window_id: hwnd,
            element_token: edit.element_token,
            text: "Foundry smoke input",
            delivery_mode: "background",
          },
          15_000,
        );
        const effect = await readFile(effectFile, "utf8").catch(
          () => undefined,
        );
        evidence.upstreamBackground = {
          outcome: text,
          verified: effect === "Foundry smoke input",
        };
        console.log(
          evidence.upstreamBackground.verified
            ? "Upstream background typing changed the fixture's value."
            : `Upstream background typing did not confirm a value change: ${JSON.stringify(text)}`,
        );
      }
    }
  }
} finally {
  await provider?.close();
  await driver?.close();
  if (windowProcess?.exitCode === null) {
    windowProcess.kill();
    await new Promise((resolve) => windowProcess.once("close", resolve));
  }
  if (record) await writeFile(record, JSON.stringify(evidence, null, 2));
  await rm(temp, { recursive: true, force: true });
}
