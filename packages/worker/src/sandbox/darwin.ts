import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonical, within } from "../platform/paths.js";
import {
  commandReadRoots,
  executableReadRoots,
  governanceStatePaths,
  offlineCommandSystemRoots,
  protectedHostPaths,
  runtimeRoot,
  runtimeServerData,
  writableTreeSystemRoots,
} from "./host.js";
import {
  SandboxError,
  type LoopbackServiceProfile,
  type OfflineCommandProfile,
  type ReadonlyAgentProfile,
  type SandboxBackend,
  type SandboxLaunch,
  type WritableTreeProfile,
} from "./types.js";

const sandboxExec = "/usr/bin/sandbox-exec";
const quote = (value: string): string => JSON.stringify(value);

/** macOS Seatbelt (`sandbox-exec`) policies. */
export const seatbeltBackend: SandboxBackend = {
  id: "seatbelt",
  kinds: [
    "writable_tree",
    "readonly_agent",
    "offline_command",
    "loopback_service",
  ],
  launch(profile, command, args) {
    switch (profile.kind) {
      case "writable_tree":
        return writableTree(profile, command, args);
      case "readonly_agent":
        return readonlyAgent(profile, command, args);
      case "offline_command":
        return offlineCommand(profile, command, args);
      case "loopback_service":
        return loopbackService(profile, command, args);
    }
  },
};

function writableTree(
  profile: WritableTreeProfile,
  command: string,
  args: string[],
): SandboxLaunch {
  if (!existsSync(sandboxExec))
    throw new SandboxError(
      "backend_missing",
      "requires sandbox-exec on this device",
    );
  const rules = seatbeltWritableTreePolicy(profile, command);
  writeFileSync(profile.policyFile, rules, { mode: 0o600 });
  return {
    command: sandboxExec,
    args: ["-f", profile.policyFile, command, ...args],
  };
}

/** The Seatbelt rules for a writable-tree session, independent of execution. */
export function seatbeltWritableTreePolicy(
  profile: WritableTreeProfile,
  command: string,
): string {
  const hidden = profile.userFiles === "hidden";
  // Seatbelt matches paths: a stack made after the profile is denied too.
  const deniedReads = hidden
    ? protectedHostPaths({ missing: true })
    : governanceStatePaths({ missing: true });
  const runtime = runtimeRoot();
  const systemRoots = writableTreeSystemRoots().map(canonical);
  for (const program of [command, ...profile.executables])
    systemRoots.push(...executableReadRoots(program, deniedReads));
  const rules = [
    "(version 1)",
    "(allow default)",
    // Without the user's files, reads start closed and open only named roots.
    ...(hidden
      ? [
          "(deny file-read-data)",
          '(allow file-read-data (literal "/") (subpath "/private/etc") (subpath "/private/var/db"))',
        ]
      : []),
    "(deny process-info*)",
    // libdispatch in the native Claude CLI needs its own unique pid.
    // Other process metadata (including the Server environment) stays denied.
    "(allow process-info* (target self))",
    ...(hidden
      ? [
          ...[
            ...systemRoots,
            runtime,
            ...profile.readRoots,
            ...profile.writeRoots,
          ].map(
            (path) =>
              `(allow file-read-data (subpath ${quote(canonical(path))}))`,
          ),
          '(allow file-read-data (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
        ]
      : []),
    ...deniedReads.map(
      (path) => `(deny file-read-data (subpath ${quote(path)}))`,
    ),
    // An installed worker runs from inside its own state directory
    // (~/.foundry/runtime): its code stays readable, and nothing else there.
    ...(deniedReads.some((path) => within(path, runtime))
      ? [
          `(allow file-read-data (subpath ${quote(runtime)}))`,
          ...deniedReads
            .filter((path) => path !== runtime && within(runtime, path))
            .map((path) => `(deny file-read-data (subpath ${quote(path)}))`),
        ]
      : []),
    // Re-allow only the named read-only trees under protected state.
    ...profile.protectedReadRoots.map(
      (path) => `(allow file-read-data (subpath ${quote(path)}))`,
    ),
    // Re-allow only the writable roots under protected state.
    ...profile.writeRoots.map(
      (path) => `(allow file-read-data (subpath ${quote(path)}))`,
    ),
    ...(hidden ? ['(deny file-read-data (regex #"/\\\\.env([^/]*$|/)"))'] : []),
    ...runtimeServerData(runtime).map(
      (path) => `(deny file-read-data (subpath ${quote(path)}))`,
    ),
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null"))',
    ...profile.writeRoots.map(
      (path) => `(allow file-write* (subpath ${quote(path)}))`,
    ),
    ...[...profile.readOnlyDirectories, ...profile.readOnlyPaths].map(
      (path) => `(deny file-write* (subpath ${quote(canonical(path))}))`,
    ),
    ...(profile.hiddenFiles ?? []).map(
      (path) => `(deny file-read-data (literal ${quote(canonical(path))}))`,
    ),
  ].join("\n");
  return rules;
}

function offlineCommand(
  profile: OfflineCommandProfile,
  command: string,
  args: string[],
): SandboxLaunch {
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata)",
    '(allow file-read-data (literal "/") (subpath "/private/etc") (subpath "/private/var/db"))',
    '(allow file-read-data (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    '(allow file-write* (literal "/dev/null"))',
    ...[
      ...offlineCommandSystemRoots(),
      ...commandReadRoots(command),
      ...profile.readRoots,
      profile.writeRoot,
      ...(profile.writeRoots ?? []),
    ].map((path) => `(allow file-read-data (subpath ${quote(path)}))`),
    ...[profile.writeRoot, ...(profile.writeRoots ?? [])].map(
      (path) => `(allow file-write* (subpath ${quote(path)}))`,
    ),
    ...profile.readOnlyPaths.map(
      (path) => `(deny file-write* (subpath ${quote(path)}))`,
    ),
  ].join("\n");
  writeFileSync(profile.policyFile, rules, { mode: 0o600 });
  return {
    command: sandboxExec,
    args: ["-f", profile.policyFile, command, ...args],
  };
}

function loopbackService(
  profile: LoopbackServiceProfile,
  command: string,
  args: string[],
): SandboxLaunch {
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata)",
    ...[
      "/usr",
      "/bin",
      "/System",
      "/Library",
      "/opt/homebrew",
      "/private/etc",
      "/private/var/db",
      ...profile.readRoots,
    ].map((path) => `(allow file-read-data (subpath ${quote(path)}))`),
    '(allow file-read-data (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    '(allow file-write* (literal "/dev/null"))',
    '(allow network-bind (local tcp "localhost:*"))',
    '(allow network-inbound (local tcp "localhost:*"))',
  ].join("\n");
  writeFileSync(profile.policyFile, rules, { mode: 0o400, flag: "wx" });
  return {
    command: sandboxExec,
    args: ["-f", profile.policyFile, command, ...args],
    endpoint: { kind: "loopback_tcp" },
  };
}

function readonlyAgent(
  profile: ReadonlyAgentProfile,
  command: string,
  args: string[],
): SandboxLaunch {
  const { home, readRoots } = profile;
  // Beyond these roots: no source trees, global user config, project skills or
  // original materials. Only the private home is ever writable.
  const roots = [
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/opt/homebrew",
    "/private/etc",
    "/private/var/db",
    dirname(command),
    home,
    ...readRoots,
  ];
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata)",
    "(allow network-outbound)",
    "(allow network-bind)",
    '(allow file-read-data (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    ...roots.map((path) => `(allow file-read-data (subpath ${quote(path)}))`),
    '(allow file-write* (literal "/dev/null"))',
    `(allow file-write* (subpath ${quote(home)}))`,
  ].join("\n");
  writeFileSync(profile.policyFile, rules, { mode: 0o400, flag: "wx" });
  return {
    command: sandboxExec,
    args: ["-f", profile.policyFile, command, ...args],
  };
}
