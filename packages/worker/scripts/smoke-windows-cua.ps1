$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'The Windows CUA smoke launcher requires a disposable GitHub-hosted runner.'
}

# The hosted runner's account is elevated. Run the fixture and Worker at
# medium integrity so the real Worker can enforce its ordinary UIPI checks.
# Make Administrators deny-only so .NET Framework compiles as a normal user.
# Otherwise CodeDOM still tries to create a high-integrity scratch directory.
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
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes {
    public int Size;
    public IntPtr Descriptor;
    public bool Inherit;
  }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern IntPtr CreateFile(string name, uint access, uint share, ref SecurityAttributes security,
    uint creation, uint attributes, IntPtr template);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint denyCount, ref MandatoryLabel deny,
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

  static void Check(bool ok, string operation) {
    if (ok) return;
    var error = new Win32Exception(Marshal.GetLastWin32Error());
    throw new InvalidOperationException(operation + ": " + error.Message, error);
  }

  public static int Run(string executable, string command, string directory, string log) {
    IntPtr token = IntPtr.Zero, restricted = IntPtr.Zero, sid = IntPtr.Zero, administrators = IntPtr.Zero;
    IntPtr output = new IntPtr(-1), input = new IntPtr(-1);
    ProcessInfo child = new ProcessInfo();
    try {
      Check(OpenProcessToken(GetCurrentProcess(), 0x1ff, out token), "OpenProcessToken");
      Check(ConvertStringSidToSid("S-1-5-32-544", out administrators), "Administrators SID");
      var deny = new MandatoryLabel { Sid = administrators };
      Check(CreateRestrictedToken(token, 0, 1, ref deny, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted), "CreateRestrictedToken");
      Check(ConvertStringSidToSid("S-1-16-8192", out sid), "ConvertStringSidToSid");
      var label = new MandatoryLabel { Sid = sid, Attributes = 0x20 };
      Check(SetTokenInformation(restricted, 25, ref label, Marshal.SizeOf(label) + GetLengthSid(sid)), "SetTokenInformation");
      var security = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = true };
      output = CreateFile(log, 0x40000000, 1, ref security, 2, 0x80, IntPtr.Zero);
      Check(output.ToInt64() != -1, "CreateFile log");
      input = CreateFile("NUL", 0x80000000, 3, ref security, 3, 0x80, IntPtr.Zero);
      Check(input.ToInt64() != -1, "CreateFile NUL");
      var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)),
        Desktop = @"winsta0\default", Flags = 0x100, Input = input, Output = output, Error = output };
      Check(CreateProcessAsUser(restricted, executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
        true, 0x08000000, IntPtr.Zero, directory, ref startup, out child), "CreateProcessAsUser");
      if (WaitForSingleObject(child.Process, 480000) != 0) throw new TimeoutException("Windows CUA smoke process");
      int code;
      Check(GetExitCodeProcess(child.Process, out code), "GetExitCodeProcess");
      return code;
    } finally {
      if (output.ToInt64() != -1) CloseHandle(output);
      if (input.ToInt64() != -1) CloseHandle(input);
      if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
      if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
      if (administrators != IntPtr.Zero) LocalFree(administrators);
      if (sid != IntPtr.Zero) LocalFree(sid);
      if (restricted != IntPtr.Zero) CloseHandle(restricted);
      if (token != IntPtr.Zero) CloseHandle(token);
    }
  }
}
'@

$scratch = Join-Path $env:LOCALAPPDATA ('Temp\foundry-cua-launch-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $scratch -Force | Out-Null
$record = $env:FOUNDRY_CUA_SMOKE_RECORD
$env:FOUNDRY_CUA_SMOKE_RECORD = Join-Path $scratch 'evidence.json'
$env:TMP = $scratch
$env:TEMP = $scratch
$log = Join-Path $scratch 'smoke.log'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Could not resolve the Node executable' }
try {
  $exit = [FoundrySmoke]::Run($node, "`"$node`" scripts/smoke-windows-cua.mjs", (Get-Location).Path, $log)
} finally {
  if (Test-Path $log) { Get-Content -Encoding UTF8 $log }
  if ($record -and (Test-Path $env:FOUNDRY_CUA_SMOKE_RECORD)) {
    Copy-Item -LiteralPath $env:FOUNDRY_CUA_SMOKE_RECORD -Destination $record
  }
  Remove-Item -LiteralPath $scratch -Recurse -Force
}
exit $exit
