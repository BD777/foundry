$ErrorActionPreference = 'Stop'

# The hosted runner's account is elevated. Run the fixture and Worker at
# medium integrity so the real Worker can enforce its ordinary UIPI checks.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class FoundrySmoke {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct StartupInfo {
    public int Size;
    public string Reserved, Desktop, Title;
    public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
    public short Show, ReservedSize;
    public IntPtr ReservedData, Input, Output, Error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint ProcessId, ThreadId;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MandatoryLabel {
    public IntPtr Sid;
    public uint Attributes;
  }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint denyCount, IntPtr deny,
    uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr restricted);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
  [DllImport("advapi32.dll")] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool SetTokenInformation(IntPtr token, int type, ref MandatoryLabel label, int size);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CreateProcessAsUser(IntPtr token, string application, StringBuilder command,
    IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
    IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  public static int Run(string executable, string command, string directory) {
    IntPtr token = IntPtr.Zero, restricted = IntPtr.Zero, sid = IntPtr.Zero;
    ProcessInfo child = new ProcessInfo();
    try {
      Check(OpenProcessToken(GetCurrentProcess(), 0x1ff, out token));
      Check(CreateRestrictedToken(token, 4, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted));
      Check(ConvertStringSidToSid("S-1-16-8192", out sid));
      var label = new MandatoryLabel { Sid = sid, Attributes = 0x20 };
      Check(SetTokenInformation(restricted, 25, ref label, Marshal.SizeOf(label) + GetLengthSid(sid)));
      var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)), Desktop = @"winsta0\default" };
      Check(CreateProcessAsUser(restricted, executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
        false, 0x08000000, IntPtr.Zero, directory, ref startup, out child));
      if (WaitForSingleObject(child.Process, 480000) != 0) throw new TimeoutException("Windows CUA smoke process");
      int code;
      Check(GetExitCodeProcess(child.Process, out code));
      return code;
    } finally {
      if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
      if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
      if (sid != IntPtr.Zero) LocalFree(sid);
      if (restricted != IntPtr.Zero) CloseHandle(restricted);
      if (token != IntPtr.Zero) CloseHandle(token);
    }
  }
}
'@

$log = Join-Path $env:RUNNER_TEMP 'foundry-cua-smoke.log'
$node = (Get-Command node -CommandType Application).Source
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
# A child PowerShell captures the test log without sharing the runner's inherited handles.
# Use a single-quoted fragment to defer the exit status read to the child.
$script = "& '$node' scripts/smoke-windows-cua.mjs *> '$log'; " + 'exit $LASTEXITCODE'
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
try {
  $exit = [FoundrySmoke]::Run($ps, "`"$ps`" -NoProfile -NonInteractive -EncodedCommand $encoded", (Get-Location).Path)
} finally {
  if (Test-Path $log) { Get-Content $log }
}
exit $exit
