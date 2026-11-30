import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { win32 } from "node:path";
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

const windowErrors = {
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
    "Approve a window locally with foundry-worker computer-use allow-window <HWND>.",
  target_changed:
    "The window identity changed. Approve the live window again on the device.",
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
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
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
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  public static extern int MessageBox(IntPtr owner, string text, string title, uint flags);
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
function Refuse($code) { @{ code = $code } | ConvertTo-Json -Compress; exit }
$current = [Diagnostics.Process]::GetCurrentProcess()
$desktop = [FoundryWindow]::Desktop($current.SessionId)
if ($desktop) { Refuse $desktop }
$ourIntegrity = [FoundryWindow]::Integrity($current.Id)
if ($ourIntegrity -lt 0) { Refuse 'target_unavailable' }
if ($ourIntegrity -ge 12288) { Refuse 'worker_elevated' }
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
[uint32]$cloaked = 0
if (-not [FoundryWindow]::IsWindowVisible($hwnd) -or [FoundryWindow]::IsIconic($hwnd) -or
    ([FoundryWindow]::DwmGetWindowAttribute($hwnd, 14, [ref]$cloaked, 4) -eq 0 -and $cloaked)) {
  Refuse 'background_unavailable'
}
if ($captureWindow -and -not [FoundryWindow]::CaptureUnobscured($hwnd)) { Refuse 'capture_occluded' }
$started = $process.StartTime.ToUniversalTime().Ticks.ToString()
if ($confirmWindow) {
  $title = New-Object Text.StringBuilder 512
  [void][FoundryWindow]::GetWindowText($hwnd, $title, $title.Capacity)
  $message = @"
Allow Foundry sessions to see and send background input to this window?

$($title.ToString())
$($process.ProcessName) (PID $owner, HWND $handleValue)

This replaces any current window approval.
"@
  # Yes/No, default No, task modal.
  if ([FoundryWindow]::MessageBox([IntPtr]::Zero, $message, 'Foundry Computer Use', 0x2124) -ne 6) {
    Refuse 'approval_declined'
  }
}
[uint32]$ownerAfter = 0
if ([FoundryWindow]::GetWindowThreadProcessId($hwnd, [ref]$ownerAfter) -ne $thread -or $ownerAfter -ne $owner) {
  Refuse 'target_changed'
}
@{ window_id = $handleValue; pid = $owner; processName = $process.ProcessName; started = $started; thread = $thread } |
  ConvertTo-Json -Compress
`;

export async function probeWindowsWindow(
  windowId?: number,
  signal?: AbortSignal,
  confirm = false,
  capture = false,
): Promise<WindowsWindow | undefined> {
  if (process.platform !== "win32")
    throw new ProviderError(
      "backend_unsupported",
      "Windows Computer Use requires Windows",
    );
  if (
    windowId !== undefined &&
    (!Number.isSafeInteger(windowId) || windowId <= 0)
  )
    throw new ProviderError("invalid_args", "HWND must be a positive integer");
  const [command, args] = windowsCuaPowerShell(
    `$handleValue = ${windowId ?? 0}\n$confirmWindow = $${confirm}\n$captureWindow = $${capture}\n${desktopProbe}`,
  );
  const result = await execBounded(command, args, {
    signal,
    timeoutMs: confirm ? 120_000 : windowsDesktopProbeTimeoutMs,
    maxOutputBytes: 4096,
  });
  if (result.timedOut && !signal?.aborted) {
    if (confirm)
      throw new ProviderError(
        "approval_declined",
        "Window approval timed out.",
      );
    throw new ProviderError(
      "target_unavailable",
      `Windows desktop verification timed out after ${windowsDesktopProbeTimeoutMs / 1000} seconds.`,
    );
  }
  if (result.code !== 0)
    throw new ProviderError(
      "target_unavailable",
      "Windows desktop and window identity could not be verified.",
    );
  const data = JSON.parse(result.stdout);
  if (typeof data.code === "string")
    throw new ProviderError(
      data.code,
      Object.hasOwn(windowErrors, data.code)
        ? windowErrors[data.code as keyof typeof windowErrors]
        : windowErrors.target_unavailable,
    );
  if (windowId === undefined) return undefined;
  if (!isWindow(data) || data.window_id !== windowId)
    throw new ProviderError(
      "target_unavailable",
      windowErrors.target_unavailable,
    );
  return data;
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

export async function approvedWindowsWindow(
  env = process.env,
  signal?: AbortSignal,
  capture = false,
): Promise<WindowsWindow> {
  const file = win32.join(windowsCuaHome(env), "approved-window.json");
  const data = await readFile(file, "utf8").then(
    JSON.parse,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (!isWindow(data)) {
    await probeWindowsWindow(undefined, signal);
    throw new ProviderError(
      "window_not_approved",
      windowErrors.window_not_approved,
    );
  }
  const current = await probeWindowsWindow(
    data.window_id,
    signal,
    false,
    capture,
  );
  if (!current || !sameWindow(data, current))
    throw new ProviderError("target_changed", windowErrors.target_changed);
  return current;
}

export async function setWindowsWindowApproval(
  windowId?: number,
): Promise<void> {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new ProviderError(
      "backend_unsupported",
      "Windows Computer Use requires Windows x64",
    );
  const home = windowsCuaHome();
  const file = win32.join(home, "approved-window.json");
  if (windowId === undefined) {
    await rm(file, { force: true });
    return;
  }
  const window = await probeWindowsWindow(windowId, undefined, true);
  const live = await probeWindowsWindow(windowId);
  if (!window || !live || !sameWindow(window, live))
    throw new ProviderError("target_changed", windowErrors.target_changed);
  await mkdir(home, { recursive: true });
  const staging = win32.join(home, `approval-${randomUUID()}.json`);
  try {
    await writeFile(staging, JSON.stringify(window), { flag: "wx" });
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
}
