import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDetector } from "../dist/resources/detector.js";
import { cuaDriverWindowsDetector } from "../dist/resources/detectors/computer-use-windows-cua-driver.js";
import { execBounded } from "../dist/resources/exec.js";
import { installResourceBackend } from "../dist/resources/install.js";
import {
  approvedWindowsWindow,
  probeWindowsWindow,
  WindowsWindowAccess,
  windowsCuaBinary,
  windowsCuaPowerShell,
} from "../dist/resources/cua-driver-windows.js";
import { cuaDriverEnv } from "../dist/resources/cua-driver-host.js";
import { createCuaDriverProvider } from "../dist/resources/providers/cua-driver.js";
import { windowsJpegEncoder } from "../dist/resources/providers/windows-image-encoder.js";
import { McpStdioClient } from "../dist/resources/providers/mcp-stdio.js";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const temp = await mkdtemp(join(tmpdir(), "foundry-cua-ci-"));
process.env.LOCALAPPDATA = temp;
const env = process.env;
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
# Keep the disposable fixture above the runner's console after the prompt closes.
$form.TopMost = $true
$form.StartPosition = 'Manual'
$form.Location = New-Object Drawing.Point 36,36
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
  await probeWindowsWindow();
  assert.ok(hwnd && window, `Interactive fixture missing: ${windowError}`);
  const live = await probeWindowsWindow(hwnd);
  const access = new WindowsWindowAccess();
  const { windows } = await access.list();
  const choice = windows.find((row) => row.title === title);
  assert.ok(choice?.app, "Worker window choice includes title and app");
  assert.deepEqual(Object.keys(choice).sort(), ["app", "id", "title"]);

  const deny = access.request(choice.id);
  await Promise.all([
    assert.rejects(deny, { code: "approval_declined" }),
    answerPrompt("Deny"),
  ]);
  await assert.rejects(approvedWindowsWindow(env), {
    code: "window_not_approved",
  });
  console.log("A local Deny leaves no approved window.");
  const timeout = access.request(choice.id);
  await Promise.all([
    assert.rejects(timeout, { code: "approval_timeout" }),
    answerPrompt(),
  ]);
  await assert.rejects(approvedWindowsWindow(env), {
    code: "window_not_approved",
  });
  console.log("The native prompt times out after one minute with no approval.");

  await Promise.all([access.request(choice.id), answerPrompt("Allow")]);
  assert.equal((await approvedWindowsWindow(env)).window_id, hwnd);
  evidence.approval = {
    listed: true,
    denied: true,
    timedOut: true,
    allowed: true,
  };
  console.log("A local Allow grants only the chosen fixture window.");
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
    assert.ok(
      !shot.isError && image && state?.capture_id,
      JSON.stringify(evidence.windowState),
    );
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
    await access.revoke();
    await assert.rejects(approvedWindowsWindow(env), {
      code: "window_not_approved",
    });
    evidence.approval.revoked = true;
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

// Only this CI script drives the dialog through UI Automation on the VM.
// The production Worker accepts no test flag, automation token or Server-supplied answer.
async function answerPrompt(button = "") {
  const [command, args] = windowsCuaPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
# WinForms can surface the button through MSAA with no UIA Invoke pattern.
# Click its visible point only when Windows confirms the fixture owns it.
if ('${button}') {
  $compiler = [CodeDom.Compiler.CompilerParameters]::new()
  $compiler.GenerateInMemory = $true
  $compiler.TempFiles = [CodeDom.Compiler.TempFileCollection]::new($env:FOUNDRY_CUA_SMOKE_TEMP, $false)
  Add-Type -CompilerParameters $compiler -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FoundryFixtureClick {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
  public static bool Click(int hwnd, int x, int y) {
    var hit = WindowFromPoint(new Point { X = x, Y = y });
    if (hit == IntPtr.Zero || GetAncestor(hit, 2) != new IntPtr(hwnd) || !SetCursorPos(x, y)) return false;
    mouse_event(2, 0, 0, 0, UIntPtr.Zero);
    mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    return true;
  }
}
'@
}
$root = [Windows.Automation.AutomationElement]::RootElement
$name = [Windows.Automation.AutomationElement]::NameProperty
$windowName = [Windows.Automation.PropertyCondition]::new($name, 'Foundry Computer Use')
$observed = @()
for ($i = 0; $i -lt 75; $i++) {
  $dialog = $root.FindFirst([Windows.Automation.TreeScope]::Children, $windowName)
  if ($dialog) {
    $descendants = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    $observed = @($descendants | ForEach-Object { $_.Current.Name })
    $caption = $observed | Where-Object { $_ -and $_.Contains('Window: Foundry CUA CI fixture') }
    if ($caption -and (-not '${button}')) { exit 0 }
    $control = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new($name, '${button}'))
    if ($caption -and $control) {
      $bounds = $control.Current.BoundingRectangle
      if (-not $bounds.IsEmpty -and [FoundryFixtureClick]::Click($dialog.Current.NativeWindowHandle,
          [int]($bounds.X + $bounds.Width / 2), [int]($bounds.Y + $bounds.Height / 2))) { exit 0 }
    }
  }
  Start-Sleep -Milliseconds 200
}
throw ("Expected a native Foundry window approval prompt for the fixture. Observed controls: " + ($observed -join ' | '))
`);
  const result = await execBounded(command, args, {
    timeoutMs: 25_000,
    env: { ...env, FOUNDRY_CUA_SMOKE_TEMP: temp },
  });
  assert.equal(result.code, 0, result.stderr);
}
