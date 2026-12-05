import { win32 } from "node:path";

/** Windows environment names are case-insensitive, even in copied env objects. */
export function windowsEnv(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const key = Object.keys(env).find(
    (key) => key.toUpperCase() === name.toUpperCase(),
  );
  return key === undefined ? undefined : env[key];
}

/** env with name set to value, every other-case spelling of name removed. */
export function withWindowsEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of Object.keys(result))
    if (key.toUpperCase() === name) delete result[key];
  result[name] = value;
  return result;
}

function systemProgram(env: NodeJS.ProcessEnv, ...segments: string[]): string {
  const root =
    windowsEnv(env, "SystemRoot") ?? windowsEnv(process.env, "SystemRoot");
  if (!root || !/^[a-z]:[\\/]/i.test(root))
    throw new Error("Windows SystemRoot must name the Windows installation");
  return win32.join(root, "System32", ...segments);
}

export function isWindowsShim(path: string): boolean {
  return /\.(cmd|bat)$/i.test(path);
}

function escapeCmdToken(token: string): string {
  return token.replace(/[\s"^&|<>()=,;]/g, "^$&");
}

/**
 * Spawn spec for a resolved, trusted .cmd/.bat forwarding shim (npm-style
 * %* passed once to a native executable). The script controls any further
 * parsing. Prefer the direct executable or Node entry point when available.
 */
export function windowsShimInvocation(
  path: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const shim = win32.normalize(path);
  if (
    win32.parse(shim).root.length < 3 ||
    !isWindowsShim(shim) ||
    /["\0\r\n\x1a]/.test(shim)
  )
    throw new Error("Expected an absolute Windows batch shim path");
  const escaped = args.map((arg) => {
    if (/[\0\r\n\x1a]/.test(arg))
      throw new Error("Batch shim arguments must be single-line text");
    // MSVC argv quoting for the final executable. Escape both cmd parsing
    // passes, first at /c and then when the shim expands %*.
    const quoted = arg.replace(/\\+"?|"/g, (run, offset: number) => {
      if (run === '"') return '\\"';
      if (run.endsWith('"')) return run.slice(0, -1).repeat(2) + '\\"';
      return offset + run.length === arg.length ? run.repeat(2) : run;
    });
    return escapeCmdToken(escapeCmdToken(`"${quoted}"`));
  });
  // An environment substitution introduces literal percent signs after
  // the percent expansion pass. Avoid CALL, which would expand them again.
  const line = [`"${shim}"`, ...escaped].join(" ");
  if (line.length > 8191)
    throw new Error("Batch shim command exceeds the cmd.exe length limit");
  return {
    command: systemProgram(env, "cmd.exe"),
    args: ["/d", "/e:on", "/v:off", "/s", "/c", '"%FOUNDRY_SHIM_LINE%"'],
    env: withWindowsEnv(env, "FOUNDRY_SHIM_LINE", line),
    windowsVerbatimArguments: true as const,
  };
}

/**
 * Replace the DACL with a protected ACL for the current user's SID.
 * Directory rules also apply to files and directories that inherit from it.
 * Use the built-in Windows PowerShell and pass the file path as data.
 */
export function windowsPrivateAclInvocation(
  path: string,
  operation: "file" | "directory",
  env: NodeJS.ProcessEnv = process.env,
) {
  const directory = operation === "directory";
  const type = directory ? "Directory" : "File";
  const script = `
    $ErrorActionPreference = 'Stop'
    $target = $env:FOUNDRY_PRIVATE_ACL_PATH
    if ([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Cannot restrict permissions on a reparse point'
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = [Security.AccessControl.${type}Security]::new()
    $acl.SetSecurityDescriptorSddlForm("D:P(A;${directory ? "OICI" : ""};FA;;;$sid)", 'Access')
    [IO.${type}]::SetAccessControl($target, $acl)
    $applied = [IO.${type}]::GetAccessControl($target, 'Access')
    $rules = @($applied.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$applied.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or
        $rules[0].InheritanceFlags -ne '${directory ? "ContainerInherit, ObjectInherit" : "None"}' -or
        $rules[0].PropagationFlags -ne 'None') {
      throw 'The filesystem did not apply the private ACL'
    }
  `;
  return {
    command: systemProgram(env, "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    env: withWindowsEnv(env, "FOUNDRY_PRIVATE_ACL_PATH", win32.resolve(path)),
  };
}
