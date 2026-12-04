import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { daemonLockHolder } from "../../device/device-pairing.js";
import { foundryStatePath } from "../../platform/state-root.js";
import { bestEffort, systemdUnitName } from "./shared.js";
import type { PlatformServiceManager } from "./types.js";

/** `Environment="KEY=value"` lines; `%` is a unit specifier, so double it. */
export function systemdEnvironmentLines(env: Record<string, string>): string {
  return Object.entries(env)
    .map(
      ([key, value]) =>
        `Environment="${`${key}=${value}`.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"\n`,
    )
    .join("");
}

export function parseSystemdEnvironment(unit: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [, quoted, bare] of unit.matchAll(
    /^Environment=(?:"((?:[^"\\]|\\.)*)"|(\S+))\s*$/gm,
  )) {
    const assignment = (quoted ?? bare ?? "")
      .replace(/\\(.)/g, "$1")
      .replace(/%%/g, "%");
    const at = assignment.indexOf("=");
    if (at > 0) env[assignment.slice(0, at)] = assignment.slice(at + 1);
  }
  return env;
}

export function systemdUnitPath(): string {
  return resolve(homedir(), ".config", "systemd", "user", systemdUnitName());
}

function reportNotRunning(command: string): void {
  console.error(
    `\nThe worker is not running: this machine has no systemd user session to start it.\nIf you switched to this account with su or sudo, sign in to it directly instead (ssh, or machinectl shell <user>@) and run the command again.\nOr start it in the foreground (or under your own supervisor) with:\n  ${command}\n`,
  );
}

function reportLingerOff(): void {
  const linger = spawnSync(
    "loginctl",
    [
      "show-user",
      String(process.getuid?.() ?? ""),
      "--property=Linger",
      "--value",
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  if (linger.status !== 0 || linger.stdout.trim() !== "no") return;
  console.log(
    `This account's services stop when it logs out. To keep the worker running, an administrator can run: sudo loginctl enable-linger ${userInfo().username}`,
  );
}

export const linuxServiceManager: PlatformServiceManager = {
  platform: "linux",

  readEnvironment() {
    try {
      return parseSystemdEnvironment(readFileSync(systemdUnitPath(), "utf8"));
    } catch {
      return {};
    }
  },

  isInstalled() {
    return existsSync(systemdUnitPath());
  },

  installedVersionLabel() {
    try {
      const directory = readlinkSync(foundryStatePath("runtime", "current"));
      return directory ? directory.split("+")[0] : undefined;
    } catch {
      return undefined;
    }
  },

  install({ config, env, logs, noStart, serviceArgs }) {
    const unitPath = systemdUnitPath();
    mkdirSync(dirname(unitPath), { recursive: true });
    const command = [process.execPath, ...serviceArgs]
      .map((value) => `'${value.replace(/'/g, "'\\''")}'`)
      .join(" ");
    writeFileSync(
      unitPath,
      `[Unit]
Description=Foundry local worker daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${config.workspacePath || homedir()}
ExecStart=${command}
${systemdEnvironmentLines(env)}Restart=always
RestartSec=5
StandardOutput=append:${logs.out}
StandardError=append:${logs.err}

[Install]
WantedBy=default.target
`,
      { mode: 0o600 },
    );
    chmodSync(unitPath, 0o600);
    if (!noStart) {
      bestEffort("systemctl", ["--user", "daemon-reload"]);
      const started = bestEffort("systemctl", [
        "--user",
        "enable",
        "--now",
        systemdUnitName(),
      ]);
      if (!started) reportNotRunning(command);
      console.log(`Installed systemd user service: ${unitPath}`);
      if (started) reportLingerOff();
      return started;
    }
    console.log(`Installed systemd user service: ${unitPath}`);
    return false;
  },

  async reinstall(host, { installService }) {
    installService(["--no-start"], { ...host, keepSettings: true });
    bestEffort("systemctl", ["--user", "daemon-reload"]);
    if (bestEffort("systemctl", ["--user", "restart", systemdUnitName()]))
      return true;
    const execStart = readFileSync(systemdUnitPath(), "utf8").match(
      /^ExecStart=(.*)$/m,
    )?.[1];
    if (!execStart) return false;
    const running = daemonLockHolder();
    if (running === undefined) reportNotRunning(execStart);
    else
      console.error(
        `\nThe worker running now (pid ${running}) still uses the previous version, and there is no systemd user session to restart it.\nStop it, then start it again with:\n  ${execStart}\n`,
      );
    return false;
  },

  uninstall() {
    const unitPath = systemdUnitPath();
    bestEffort("systemctl", ["--user", "disable", "--now", systemdUnitName()]);
    if (existsSync(unitPath)) {
      rmSync(unitPath);
    }
    bestEffort("systemctl", ["--user", "daemon-reload"]);
    console.log(`Removed systemd user service: ${unitPath}`);
  },

  printStatus() {
    const unitPath = systemdUnitPath();
    console.log(
      `Service: ${existsSync(unitPath) ? unitPath : "not installed"}`,
    );
    const result = spawnSync(
      "systemctl",
      ["--user", "is-active", systemdUnitName()],
      { encoding: "utf8" },
    );
    console.log(`Systemd: ${(result.stdout || "unknown").trim()}`);
  },
};
