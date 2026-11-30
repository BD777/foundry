import { randomUUID } from "node:crypto";
import type { WindowsWindowAccessResult } from "@bd777/foundry-protocol";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { windowsPowerShell } from "../platform/process/windows-job.js";
import { windowsEnv } from "../platform/windows.js";
import { execBounded } from "./exec.js";
import { ProviderError } from "./provider.js";

export function windowsCuaPowerShell(script: string): [string, string[]] {
  // A parent pwsh can pass its PowerShell 7 module path into Windows
  // PowerShell 5.1. Resolve built-in commands from the executable we launch.
  return windowsPowerShell(`$env:PSModulePath = Join-Path $PSHOME 'Modules'
$ProgressPreference = 'SilentlyContinue'
${script}`);
}

export const windowsCuaRelease = {
  version: "0.69.2",
  asset: "cua-driver-rs-0.69.2-windows-x86_64-binary.zip",
  sha256: "4d433429e7047d0bd9ac27ed4cc08855c6ed4eabc3d48584eb1836739807b459",
};

export function windowsCuaHome(env = process.env): string {
  const localAppData = windowsEnv(env, "LOCALAPPDATA");
  if (!localAppData || !win32.isAbsolute(localAppData))
    throw new ProviderError(
      "backend_unavailable",
      "The Windows user profile has no LOCALAPPDATA",
    );
  return win32.join(localAppData, "Foundry", "cua-driver");
}

export function windowsCuaBinary(env = process.env): string {
  return win32.join(
    windowsCuaHome(env),
    windowsCuaRelease.version,
    "cua-driver.exe",
  );
}

export function resolveWindowsCuaBinary(env = process.env): string | undefined {
  if (process.arch !== "x64") return undefined;
  const binary = windowsCuaBinary(env);
  return existsSync(binary) ? binary : undefined;
}

export interface WindowsWindow {
  window_id: number;
  pid: number;
  processName: string;
  started: string;
  thread: number;
}

interface WindowCandidate extends WindowsWindow {
  title: string;
}

export const windowsWindowErrors = {
  console_unavailable: "Run the Worker in an active Windows sign-in session.",
  screen_locked: "Unlock the Windows session and return to its normal desktop.",
  worker_elevated:
    "Run the Foundry Worker as the signed-in user without elevation.",
  target_closed:
    "The approved window has closed. Approve a live window on the device.",
  target_elevated:
    "The window belongs to an elevated or higher-integrity process. Windows UIPI blocks this target.",
  target_unavailable:
    "Windows could not verify the window owner or its integrity level.",
  background_unavailable:
    "Restore the window on the current Windows desktop before using it.",
  window_not_approved:
    "Choose a window in Foundry, then allow it on the Windows PC.",
  target_changed:
    "The window identity changed. Approve the live window again on the device.",
  approval_timeout: "Window approval timed out on the device.",
  approval_in_progress:
    "Answer the current window prompt before requesting another.",
  approval_declined: "Window approval was declined on the device.",
  capture_occluded:
    "Move overlapping windows away from the approved window and take a fresh screenshot.",
} as const;

// A cold PowerShell Add-Type invocation can take several seconds.
export const windowsDesktopProbeTimeoutMs = 15_000;

// Query the calling session and the actual HWND owner. The Windows process
// token's integrity RID is stronger than inferring elevation from a process name.
const desktopProbe = String.raw`
$ErrorActionPreference = 'Stop'
# A standard-integrity process can still have an enabled Administrators SID.
# Give CodeDOM a private scratch location instead of its high-integrity preset.
$compiler = [CodeDom.Compiler.CompilerParameters]::new()
$compiler.GenerateInMemory = $true
$compiler.TempFiles = [CodeDom.Compiler.TempFileCollection]::new($env:FOUNDRY_CUA_PROBE_DIR, $false)
[void]$compiler.ReferencedAssemblies.Add('System.dll')
Add-Type -CompilerParameters $compiler -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class FoundryWindow {
  [DllImport("wtsapi32.dll", SetLastError=true)]
  static extern bool WTSQuerySessionInformation(IntPtr server, int session, int info, out IntPtr value, out int size);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", EntryPoint="GetUserObjectInformationW")]
  static extern bool GetUserObjectFlags(IntPtr station, int index, out StationFlags value, uint length, out uint needed);
  [StructLayout(LayoutKind.Sequential)] struct StationFlags { public int inherit, reserved, flags; }
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  static extern bool GetUserObjectInformation(IntPtr desktop, int index, StringBuilder value, uint length, out uint needed);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out uint value, uint size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
  delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  public static IntPtr[] List() {
    var windows = new List<IntPtr>();
    EnumWindows((hwnd, data) => {
      if (Visible(hwnd) && Title(hwnd).Length > 0) windows.Add(hwnd);
      return windows.Count < 100;
    }, IntPtr.Zero);
    return windows.ToArray();
  }
  public static bool Visible(IntPtr hwnd) {
    uint cloaked;
    return IsWindowVisible(hwnd) && !IsIconic(hwnd) &&
      (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) != 0 || cloaked == 0);
  }
  public static string Title(IntPtr hwnd) {
    var text = new StringBuilder(257);
    GetWindowText(hwnd, text, text.Capacity);
    return Clean(text.ToString());
  }
  public static string Clean(string text) {
    return System.Text.RegularExpressions.Regex.Replace(text, @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]", " ").Trim();
  }
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int info, IntPtr value, int size, out int needed);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  public static string Desktop(int session) {
    IntPtr value; int size;
    // WTSConnectState=8, WTSActive=0.
    if (session == 0 || !WTSQuerySessionInformation(IntPtr.Zero, session, 8, out value, out size))
      return "console_unavailable";
    try { if (size < 4 || Marshal.ReadInt32(value) != 0) return "console_unavailable"; }
    finally { WTSFreeMemory(value); }
    StationFlags flags; uint required;
    IntPtr station = GetProcessWindowStation();
    if (station == IntPtr.Zero || !GetUserObjectFlags(station, 1, out flags, 12, out required) ||
        (flags.flags & 1) == 0) return "console_unavailable";
    IntPtr desktop = OpenInputDesktop(0, false, 1);
    if (desktop == IntPtr.Zero) return "screen_locked";
    try {
      var name = new StringBuilder(256); uint needed;
      return GetUserObjectInformation(desktop, 2, name, 512, out needed) &&
        String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase) ? "" : "screen_locked";
    } finally { CloseDesktop(desktop); }
  }
  // The pinned driver can crop the desktop if PrintWindow and WGC both
  // fail. Check overlapping windows before and after image capture.
  public static bool CaptureUnobscured(IntPtr target) {
    Rect area;
    if (!GetWindowRect(target, out area) || area.left >= area.right || area.top >= area.bottom)
      return false;
    IntPtr other = GetWindow(target, 3); // GW_HWNDPREV, higher in z-order.
    for (int i = 0; other != IntPtr.Zero && i < 10000; i++, other = GetWindow(other, 3)) {
      if (!IsWindowVisible(other) || IsIconic(other)) continue;
      uint cloaked;
      if (DwmGetWindowAttribute(other, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
      Rect rect;
      if (GetWindowRect(other, out rect) && rect.left < area.right && rect.right > area.left &&
          rect.top < area.bottom && rect.bottom > area.top) return false;
    }
    return other == IntPtr.Zero;
  }
  public static int Integrity(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 8, out token)) return -1;
      try {
        int size;
        GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
        if (size <= 0) return -1;
        IntPtr data = Marshal.AllocHGlobal(size);
        try {
          if (!GetTokenInformation(token, 25, data, size, out size)) return -1;
          IntPtr sid = Marshal.ReadIntPtr(data);
          uint last = (uint)(Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1);
          return Marshal.ReadInt32(GetSidSubAuthority(sid, last));
        } finally { Marshal.FreeHGlobal(data); }
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
function Refuse($code) { @{ code = $code } | ConvertTo-Json -Compress; exit }
$current = [Diagnostics.Process]::GetCurrentProcess()
$desktop = [FoundryWindow]::Desktop($current.SessionId)
if ($desktop) { Refuse $desktop }
$ourIntegrity = [FoundryWindow]::Integrity($current.Id)
if ($ourIntegrity -lt 0) { Refuse 'target_unavailable' }
if ($ourIntegrity -ge 12288) { Refuse 'worker_elevated' }
if ($listWindows) {
  $windows = foreach ($hwnd in [FoundryWindow]::List()) {
    [uint32]$owner = 0
    $thread = [FoundryWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
    $process = Get-Process -Id $owner -ErrorAction SilentlyContinue
    if (-not $thread -or -not $process -or $process.SessionId -ne $current.SessionId) { continue }
    try { $started = $process.StartTime.ToUniversalTime().Ticks.ToString() } catch { continue }
    $title = [FoundryWindow]::Title($hwnd)
    if ($title) {
      @{ window_id = $hwnd.ToInt64(); pid = $owner; processName = $process.ProcessName;
         started = $started; thread = $thread; title = $title }
    }
  }
  ConvertTo-Json -InputObject @($windows | Where-Object { $_ }) -Compress
  exit
}
if ($handleValue -eq 0) { '{}' ; exit }
$hwnd = [IntPtr]$handleValue
[uint32]$owner = 0
$thread = [FoundryWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
if (-not $thread -or [FoundryWindow]::GetAncestor($hwnd, 2) -ne $hwnd) { Refuse 'target_closed' }
$process = Get-Process -Id $owner -ErrorAction SilentlyContinue
if (-not $process -or $process.SessionId -ne $current.SessionId) { Refuse 'target_closed' }
$integrity = [FoundryWindow]::Integrity($owner)
if ($integrity -lt 0) { Refuse 'target_unavailable' }
if ($integrity -ge 12288 -or $integrity -gt $ourIntegrity) { Refuse 'target_elevated' }
if (-not [FoundryWindow]::Visible($hwnd)) { Refuse 'background_unavailable' }
if ($captureWindow -and -not [FoundryWindow]::CaptureUnobscured($hwnd)) { Refuse 'capture_occluded' }
$started = $process.StartTime.ToUniversalTime().Ticks.ToString()
$title = [FoundryWindow]::Title($hwnd)
if ($expectedWindow) {
  $expected = $expectedWindow | ConvertFrom-Json
  if ($expected.pid -ne $owner -or $expected.thread -ne $thread -or $expected.started -cne $started -or
      $expected.processName -cne $process.ProcessName -or $expected.title -cne $title) { Refuse 'target_changed' }
}
if ($confirmWindow) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $form = New-Object Windows.Forms.Form
  $form.Text = 'Foundry Computer Use'
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.AutoSize = $true
  $form.AutoSizeMode = 'GrowAndShrink'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.TopMost = $true
  $layout = New-Object Windows.Forms.FlowLayoutPanel
  $layout.AutoSize = $true
  $layout.FlowDirection = 'TopDown'
  $layout.WrapContents = $false
  $layout.Padding = New-Object Windows.Forms.Padding 12
  $form.Controls.Add($layout)
  $label = New-Object Windows.Forms.Label
  $label.AutoSize = $true
  $label.UseMnemonic = $false
  $label.MaximumSize = New-Object Drawing.Size 420,0
  $app = [FoundryWindow]::Clean($process.ProcessName)
  $label.Text = @"
Allow Foundry sessions to view and send background input to this window?

App: $app
Window: $title

This replaces any current window approval.
"@
  $label.AccessibleName = $label.Text
  $layout.Controls.Add($label)
  $buttons = New-Object Windows.Forms.FlowLayoutPanel
  $buttons.AutoSize = $true
  $layout.Controls.Add($buttons)
  $allow = New-Object Windows.Forms.Button
  $allow.Text = 'Allow'
  $allow.DialogResult = 'Yes'
  $buttons.Controls.Add($allow)
  $deny = New-Object Windows.Forms.Button
  $deny.Text = 'Deny'
  $deny.DialogResult = 'No'
  $buttons.Controls.Add($deny)
  $form.CancelButton = $deny
  $form.ActiveControl = $deny
  $timer = New-Object Windows.Forms.Timer
  $timer.Interval = 60000
  $timer.Add_Tick({ $timer.Stop(); $form.DialogResult = 'Abort' })
  try {
    $timer.Start()
    $decision = $form.ShowDialog()
  } finally {
    $timer.Dispose()
    $form.Dispose()
  }
  if ($decision -eq 'Abort') { Refuse 'approval_timeout' }
  if ($decision -ne 'Yes') { Refuse 'approval_declined' }
  if ([FoundryWindow]::Title($hwnd) -cne $title) { Refuse 'target_changed' }
}
[uint32]$ownerAfter = 0
if ([FoundryWindow]::GetWindowThreadProcessId($hwnd, [ref]$ownerAfter) -ne $thread -or $ownerAfter -ne $owner) {
  Refuse 'target_changed'
}
@{ window_id = $handleValue; pid = $owner; processName = $process.ProcessName; started = $started;
   thread = $thread; title = $title } | ConvertTo-Json -Compress
`;

async function runDesktopProbe(
  mode: {
    windowId?: number;
    list?: boolean;
    confirm?: boolean;
    capture?: boolean;
    expected?: WindowCandidate;
  },
  signal?: AbortSignal,
): Promise<unknown> {
  if (process.platform !== "win32")
    throw new ProviderError(
      "backend_unsupported",
      "Windows Computer Use requires Windows",
    );
  if (
    mode.windowId !== undefined &&
    (!Number.isSafeInteger(mode.windowId) || mode.windowId <= 0)
  )
    throw new ProviderError("invalid_args", "HWND must be a positive integer");
  const script = `$handleValue = ${mode.windowId ?? 0}
$listWindows = $${Boolean(mode.list)}
$confirmWindow = $${Boolean(mode.confirm)}
$captureWindow = $${Boolean(mode.capture)}
$expectedWindow = $env:FOUNDRY_CUA_EXPECTED_WINDOW
${desktopProbe}`;
  const [command, args] = windowsCuaPowerShell(
    "& ([ScriptBlock]::Create($env:FOUNDRY_CUA_DESKTOP_PROBE))",
  );
  if (mode.confirm) {
    // SW_HIDE on the process can swallow WinForms' first ShowWindow call.
    // Hide just PowerShell's console and allow the native form to show.
    args.unshift("-WindowStyle", "Hidden");
  }
  const directory = await mkdtemp(join(tmpdir(), "foundry-desktop-probe-"));
  const result = await execBounded(command, args, {
    signal,
    windowsHide: !mode.confirm,
    env: {
      ...process.env,
      FOUNDRY_CUA_DESKTOP_PROBE: script,
      FOUNDRY_CUA_PROBE_DIR: directory,
      FOUNDRY_CUA_EXPECTED_WINDOW: mode.expected
        ? JSON.stringify(mode.expected)
        : undefined,
    },
    timeoutMs: mode.confirm ? 80_000 : windowsDesktopProbeTimeoutMs,
    maxOutputBytes: mode.list ? 256 * 1024 : 4096,
  }).finally(() => rm(directory, { recursive: true, force: true }));
  signal?.throwIfAborted();
  if (result.timedOut) {
    if (mode.confirm)
      throw new ProviderError(
        "approval_timeout",
        windowsWindowErrors.approval_timeout,
      );
    throw new ProviderError(
      "target_unavailable",
      `Windows desktop verification timed out after ${windowsDesktopProbeTimeoutMs / 1000} seconds.`,
    );
  }
  if (result.code !== 0)
    throw Object.assign(
      new ProviderError(
        "target_unavailable",
        windowsWindowErrors.target_unavailable,
      ),
      {
        cause: new Error(
          result.stderr.trim() ||
            `PowerShell probe exited with status ${result.code}`,
        ),
      },
    );
  const data = JSON.parse(result.stdout);
  if (typeof data?.code === "string")
    throw new ProviderError(
      data.code,
      Object.hasOwn(windowsWindowErrors, data.code)
        ? windowsWindowErrors[data.code as keyof typeof windowsWindowErrors]
        : windowsWindowErrors.target_unavailable,
    );
  return data;
}

export async function probeWindowsWindow(
  windowId?: number,
  signal?: AbortSignal,
  confirm = false,
  capture = false,
  expected?: WindowCandidate,
): Promise<WindowCandidate | undefined> {
  const data = await runDesktopProbe(
    { windowId, confirm, capture, expected },
    signal,
  );
  if (windowId === undefined) return undefined;
  if (!isCandidate(data) || data.window_id !== windowId)
    throw new ProviderError(
      "target_unavailable",
      windowsWindowErrors.target_unavailable,
    );
  return data;
}

async function listWindows(signal?: AbortSignal): Promise<WindowCandidate[]> {
  const data = await runDesktopProbe({ list: true }, signal);
  if (!Array.isArray(data))
    throw new ProviderError(
      "target_unavailable",
      windowsWindowErrors.target_unavailable,
    );
  return data.filter(isCandidate);
}

function isCandidate(data: unknown): data is WindowCandidate {
  return isWindow(data) && typeof (data as WindowCandidate).title === "string";
}

function isWindow(window: unknown): window is WindowsWindow {
  if (!window || typeof window !== "object") return false;
  const w = window as WindowsWindow;
  return (
    [w.window_id, w.pid, w.thread].every(
      (id) => Number.isSafeInteger(id) && id > 0,
    ) &&
    typeof w.processName === "string" &&
    !!w.processName &&
    typeof w.started === "string" &&
    /^\d+$/.test(w.started)
  );
}

export function sameWindow(a: WindowsWindow, b: WindowsWindow): boolean {
  return (
    a.window_id === b.window_id &&
    a.pid === b.pid &&
    a.processName === b.processName &&
    a.started === b.started &&
    a.thread === b.thread
  );
}

async function readOptionalFile(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

export async function approvedWindowsWindow(
  env = process.env,
  signal?: AbortSignal,
  capture = false,
): Promise<WindowsWindow> {
  const home = windowsCuaHome(env);
  const approvalFile = join(home, "approved-window.json");
  const raw = await readOptionalFile(approvalFile);
  const data = raw === undefined ? undefined : JSON.parse(raw);
  const revisionFile = join(home, "approval-revision");
  const revision = await readOptionalFile(revisionFile);
  if (
    !isWindow(data) ||
    (data as { revision?: string }).revision !== revision
  ) {
    await probeWindowsWindow(undefined, signal);
    throw new ProviderError(
      "window_not_approved",
      windowsWindowErrors.window_not_approved,
    );
  }
  const current = await probeWindowsWindow(
    data.window_id,
    signal,
    false,
    capture,
  );
  if (!current || !sameWindow(data, current))
    throw new ProviderError(
      "target_changed",
      windowsWindowErrors.target_changed,
    );
  // A revocation may have happened during the desktop probe.
  if (
    revision !== (await readOptionalFile(revisionFile)) ||
    raw !== (await readOptionalFile(approvalFile))
  )
    throw new ProviderError(
      "window_not_approved",
      windowsWindowErrors.window_not_approved,
    );
  return current;
}

async function replaceApprovalFile(
  home: string,
  name: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(home, { recursive: true });
  const staging = join(home, `approval-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, content, { flag: "wx" });
    signal?.throwIfAborted();
    await rename(staging, join(home, name));
  } finally {
    await rm(staging, { force: true });
  }
}

function checkWindowsPlatform(): void {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new ProviderError(
      "backend_unsupported",
      "Windows Computer Use requires Windows x64",
    );
}

async function revokeWindow(home: string): Promise<void> {
  // Invalidate even a prompt opened in another process (the local CLI).
  await replaceApprovalFile(home, "approval-revision", randomUUID());
  await rm(join(home, "approved-window.json"), { force: true });
}

async function approveWindow(
  home: string,
  windowId: number,
  probe: typeof probeWindowsWindow,
  signal?: AbortSignal,
  expected?: WindowCandidate,
): Promise<void> {
  const revisionFile = join(home, "approval-revision");
  const revision = await readOptionalFile(revisionFile);
  const confirmed = await probe(windowId, signal, true, false, expected);
  const live = await probe(windowId, signal);
  if (
    !confirmed ||
    !live ||
    !sameWindow(confirmed, live) ||
    confirmed.title !== live.title
  )
    throw new ProviderError(
      "target_changed",
      windowsWindowErrors.target_changed,
    );
  if (revision !== (await readOptionalFile(revisionFile)))
    throw new ProviderError(
      "window_not_approved",
      windowsWindowErrors.window_not_approved,
    );
  const { window_id, pid, processName, started, thread } = live;
  await replaceApprovalFile(
    home,
    "approved-window.json",
    JSON.stringify({ window_id, pid, processName, started, thread, revision }),
    signal,
  );
}

export async function setWindowsWindowApproval(
  windowId?: number,
): Promise<void> {
  checkWindowsPlatform();
  const home = windowsCuaHome();
  if (windowId === undefined) return revokeWindow(home);
  await approveWindow(home, windowId, probeWindowsWindow);
}

interface WindowAccessPlatform {
  check(): void;
  home(): string;
  list: typeof listWindows;
  probe: typeof probeWindowsWindow;
}

export class WindowsWindowAccess {
  private choices = new Map<string, WindowCandidate>();
  private validUntil = 0;
  private prompt?: AbortController;

  constructor(
    private readonly platform: WindowAccessPlatform = {
      check: checkWindowsPlatform,
      home: windowsCuaHome,
      list: listWindows,
      probe: probeWindowsWindow,
    },
  ) {}

  async list(signal?: AbortSignal): Promise<WindowsWindowAccessResult> {
    this.platform.check();
    if (this.prompt)
      throw new ProviderError(
        "approval_in_progress",
        windowsWindowErrors.approval_in_progress,
      );
    const candidates = await this.platform.list(signal);
    signal?.throwIfAborted();
    const key = (window: WindowCandidate) =>
      JSON.stringify([
        window.window_id,
        window.pid,
        window.processName,
        window.started,
        window.thread,
        window.title,
      ]);
    const previous = new Map(
      [...this.choices].map(([id, candidate]) => [key(candidate), id]),
    );
    this.choices = new Map(
      candidates.map((candidate) => [
        previous.get(key(candidate)) ?? randomUUID(),
        candidate,
      ]),
    );
    this.validUntil = Date.now() + 2 * 60_000;
    return {
      ok: true,
      windows: [...this.choices].map(([id, candidate]) => ({
        id,
        title: candidate.title,
        app: candidate.processName
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
          .trim(),
      })),
    };
  }

  async request(choice: string, signal?: AbortSignal): Promise<void> {
    this.platform.check();
    if (this.prompt)
      throw new ProviderError(
        "approval_in_progress",
        windowsWindowErrors.approval_in_progress,
      );
    const expected = this.choices.get(choice);
    if (!expected || Date.now() >= this.validUntil)
      throw new ProviderError(
        "target_changed",
        "Refresh the window list and choose a live window.",
      );
    this.prompt = new AbortController();
    try {
      const guard = signal
        ? AbortSignal.any([signal, this.prompt.signal])
        : this.prompt.signal;
      await approveWindow(
        this.platform.home(),
        expected.window_id,
        this.platform.probe,
        guard,
        expected,
      );
    } finally {
      this.prompt = undefined;
    }
  }

  async revoke(): Promise<void> {
    this.platform.check();
    this.prompt?.abort();
    this.choices.clear();
    await revokeWindow(this.platform.home());
  }
}
