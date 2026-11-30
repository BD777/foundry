$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'The Windows CUA smoke launcher requires a disposable GitHub-hosted runner.'
}

# The hosted runner starts elevated. Lower only this test shell's integrity
# so Node and its fixtures inherit medium integrity on the interactive desktop.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class FoundrySmoke {
  [StructLayout(LayoutKind.Sequential)]
  struct MandatoryLabel {
    public IntPtr Sid;
    public uint Attributes;
  }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
  [DllImport("advapi32.dll")] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool SetTokenInformation(IntPtr token, int type, ref MandatoryLabel label, int size);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  public static void UseMediumIntegrity() {
    IntPtr token = IntPtr.Zero, sid = IntPtr.Zero;
    try {
      Check(OpenProcessToken(GetCurrentProcess(), 0x80, out token)); // TOKEN_ADJUST_DEFAULT
      Check(ConvertStringSidToSid("S-1-16-8192", out sid)); // Medium integrity
      var label = new MandatoryLabel { Sid = sid, Attributes = 0x20 }; // SE_GROUP_INTEGRITY
      Check(SetTokenInformation(token, 25, ref label, Marshal.SizeOf(label) + GetLengthSid(sid)));
    } finally {
      if (sid != IntPtr.Zero) LocalFree(sid);
      if (token != IntPtr.Zero) CloseHandle(token);
    }
  }
}
'@

[FoundrySmoke]::UseMediumIntegrity()
node scripts/smoke-windows-cua.mjs
exit $LASTEXITCODE
