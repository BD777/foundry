import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../secret-redaction.js";
import {
  defaultKeyringMessages,
  type KeyringStatus,
  type PlatformKeyring,
} from "./types.js";

const service = "org.freedesktop.secrets";
const servicePath = "/org/freedesktop/secrets";
const defaultKeyringName = "Default_keyring";

const packageCommands = [
  [
    "/usr/bin/apt-get",
    "-y",
    "--no-install-recommends",
    "install",
    "dbus-bin",
    "gnome-keyring",
  ],
  ["/usr/bin/dnf", "-y", "install", "dbus-tools", "gnome-keyring"],
  [
    "/usr/bin/pacman",
    "--sync",
    "--needed",
    "--noconfirm",
    "dbus",
    "gnome-keyring",
  ],
] as const;

function packageCommand() {
  return packageCommands.find(([program]) => existsSync(program));
}

function secretServiceCall(path: string, method: string, ...args: string[]) {
  return spawnSync(
    "dbus-send",
    [
      "--session",
      "--print-reply",
      "--reply-timeout=1500",
      `--dest=${service}`,
      path,
      method,
      ...args,
    ],
    { encoding: "utf8", timeout: 2000 },
  );
}

function keyringsDirectory(): string {
  const dataHome =
    process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(dataHome, "keyrings");
}

function hasExistingKeyringFiles(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).some(
      (entry) => entry === "default" || entry.endsWith(".keyring"),
    );
  } catch {
    return true;
  }
}

function readDefaultCollectionPath(): {
  ok: boolean;
  path?: string;
  missing?: boolean;
} {
  const alias = secretServiceCall(
    servicePath,
    "org.freedesktop.Secret.Service.ReadAlias",
    "string:default",
  );
  if (alias.status !== 0) {
    const missing =
      (alias.error as NodeJS.ErrnoException)?.code === "ENOENT" ||
      /org\.freedesktop\.DBus\.Error\.ServiceUnknown/.test(alias.stderr ?? "");
    return { ok: false, missing };
  }
  const path = /object path "([^"]+)"/.exec(alias.stdout)?.[1];
  return { ok: Boolean(path), path };
}

function readCollectionLocked(path: string): boolean | undefined {
  const locked = secretServiceCall(
    path,
    "org.freedesktop.DBus.Properties.Get",
    "string:org.freedesktop.Secret.Collection",
    "string:Locked",
  );
  if (locked.status !== 0) return undefined;
  if (/\bboolean false\b/.test(locked.stdout)) return false;
  if (/\bboolean true\b/.test(locked.stdout)) return true;
  return undefined;
}

function tryUnlockPasswordlessCollection(path: string): boolean {
  const reply = secretServiceCall(
    servicePath,
    "org.freedesktop.Secret.Service.Unlock",
    `array:objpath:${path}`,
  );
  if (reply.status !== 0) return false;
  const objectPaths = [...reply.stdout.matchAll(/object path "([^"]+)"/g)].map(
    (match) => match[1]!,
  );
  const promptPath = objectPaths.at(-1);
  if (promptPath && promptPath !== "/") {
    secretServiceCall(promptPath, "org.freedesktop.Secret.Prompt.Dismiss");
    return false;
  }
  return readCollectionLocked(path) === false;
}

function initializePasswordlessDefaultKeyring(): string | undefined {
  const probe = spawnSync("gnome-keyring-daemon", ["--version"], {
    encoding: "utf8",
    timeout: 2000,
  });
  if (probe.status !== 0) return undefined;

  const dir = keyringsDirectory();
  if (hasExistingKeyringFiles(dir)) return undefined;

  const now = Math.floor(Date.now() / 1000);
  const keyringPath = join(dir, `${defaultKeyringName}.keyring`);
  const pointerPath = join(dir, "default");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      keyringPath,
      [
        "[keyring]",
        "display-name=Default keyring",
        `ctime=${now}`,
        `mtime=${now}`,
        "lock-on-idle=false",
        "lock-after=false",
        "",
      ].join("\n"),
      { mode: 0o600, flag: "wx" },
    );
    writeFileSync(pointerPath, defaultKeyringName, {
      mode: 0o600,
      flag: "wx",
    });
  } catch {
    return undefined;
  }

  const reload = spawnSync(
    "gnome-keyring-daemon",
    ["--daemonize", "--replace", "--components=secrets"],
    { encoding: "utf8", timeout: 5000 },
  );
  if (reload.status !== 0) return undefined;

  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const alias = readDefaultCollectionPath();
    if (alias.ok && alias.path && alias.path !== "/") return alias.path;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return undefined;
}

function inspectLinuxKeyring(): KeyringStatus {
  const alias = readDefaultCollectionPath();
  if (!alias.ok) {
    return alias.missing && packageCommand() ? "missing" : "unavailable";
  }
  let path = alias.path!;
  if (path === "/") {
    const initialized = initializePasswordlessDefaultKeyring();
    if (!initialized) return "locked";
    path = initialized;
  }
  const locked = readCollectionLocked(path);
  if (locked === undefined) return "unavailable";
  if (!locked) return undefined;
  return tryUnlockPasswordlessCollection(path) ? undefined : "locked";
}

async function installLinuxKeyring(): Promise<{ ok: boolean; log: string }> {
  const command = packageCommand();
  if (!command)
    return {
      ok: false,
      log: "Install a Linux Secret Service provider on this device.",
    };
  const [program, ...args] = command;
  const root = process.getuid?.() === 0;
  const sudo = "/usr/bin/sudo";
  const escalation =
    "One-click installation requires the Worker to have non-interactive permission to run the system package manager.";
  if (!root && !existsSync(sudo)) return { ok: false, log: escalation };
  return await new Promise((resolve) => {
    execFile(
      root ? program : sudo,
      root ? args : ["-n", "--", program, ...args],
      { timeout: 4 * 60_000, maxBuffer: 512 * 1024 },
      (error, stdout, stderr) => {
        const output = redactSecrets(`${stdout}\n${stderr}`)
          .trim()
          .slice(-8000);
        if (!error) return resolve({ ok: true, log: output });
        const reason =
          /sudo:.*(?:password|not allowed|not in the sudoers)/i.test(stderr)
            ? escalation
            : "The system package manager could not install the Linux keyring.";
        resolve({ ok: false, log: `${output}\n${reason}`.trim() });
      },
    );
  });
}

function linuxSessionDbusSocket(): string | undefined {
  const match = /(?:^|;)unix:path=([^,;]+)/.exec(
    process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
  );
  if (match?.[1] && existsSync(match[1])) return match[1];
  const uid = process.getuid?.();
  if (uid !== undefined) {
    const fallback = `/run/user/${uid}/bus`;
    if (existsSync(fallback)) return fallback;
  }
  return undefined;
}

export const linuxPlatformKeyring: PlatformKeyring = {
  platform: "linux",
  inspect: inspectLinuxKeyring,
  statusMessage: (status) => defaultKeyringMessages[status],
  installIfMissing: installLinuxKeyring,
  prepareIsolatedHome: () => {},
  prepareSandboxAccess() {
    const env: Record<string, string> = {};
    const connectSockets: string[] = [];
    const dbusSocket = linuxSessionDbusSocket();
    if (dbusSocket) {
      connectSockets.push(dbusSocket);
      env.DBUS_SESSION_BUS_ADDRESS =
        process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${dbusSocket}`;
    }
    if (process.env.XDG_RUNTIME_DIR) {
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    }
    return { env, protectedReadRoots: [], connectSockets };
  },
};
