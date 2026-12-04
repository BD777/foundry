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
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { workerPackagePath } from "../../platform/package-root.js";
import {
  foundryStatePath,
  foundryStateRoot,
} from "../../platform/state-root.js";
import { writeFileAtomic } from "../../platform/storage.js";
import { ensureWorkerApp, workerLauncherScript } from "../mac-worker-app.js";
import { bestEffort, serviceLabel, watchdogLabel } from "./shared.js";
import type { PlatformServiceManager } from "./types.js";

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function environmentVariablesXML(env: Record<string, string>): string {
  return Object.entries(env)
    .map(
      ([key, value]) =>
        `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`,
    )
    .join("\n");
}

export function launchdPlistPath(): string {
  return resolve(
    homedir(),
    "Library",
    "LaunchAgents",
    `${serviceLabel()}.plist`,
  );
}

/**
 * One launchctl call. launchctl can wait on a job that will not stop, and an
 * install or update must never hang on it, so each call has a time limit.
 */
function launchctl(args: string[], options: { quiet?: boolean } = {}): boolean {
  if (options.quiet)
    return (
      spawnSync("launchctl", args, { stdio: "ignore", timeout: 30_000 })
        .status === 0
    );
  return bestEffort("launchctl", args, { timeoutMs: 30_000 });
}

export const darwinServiceManager: PlatformServiceManager = {
  platform: "darwin",

  readEnvironment() {
    try {
      const plutil = spawnSync(
        "/usr/bin/plutil",
        [
          "-extract",
          "EnvironmentVariables",
          "json",
          "-o",
          "-",
          launchdPlistPath(),
        ],
        { encoding: "utf8", timeout: 5_000 },
      );
      return plutil.status === 0 ? JSON.parse(plutil.stdout) : {};
    } catch {
      return {};
    }
  },

  isInstalled() {
    return existsSync(launchdPlistPath());
  },

  installedVersionLabel() {
    try {
      const directory = readlinkSync(foundryStatePath("runtime", "current"));
      return directory ? directory.split("+")[0] : undefined;
    } catch {
      return undefined;
    }
  },

  install({ config, host, env, logs, noStart, serviceArgs }) {
    const plistPath = launchdPlistPath();
    mkdirSync(dirname(plistPath), { recursive: true });
    const command = [process.execPath, ...serviceArgs];
    const appExecutable = host.macApp
      ? ensureWorkerApp(workerLauncherScript({ command, env, logs }))
      : undefined;
    const argsXML = (appExecutable ? [appExecutable] : command)
      .map((value) => `    <string>${xmlEscape(value)}</string>`)
      .join("\n");
    writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${serviceLabel()}</string>
  <key>ProgramArguments</key>
  <array>
${argsXML}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logs.out)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logs.err)}</string>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(config.workspacePath || homedir())}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentVariablesXML(env)}
  </dict>
</dict>
</plist>
`,
      { mode: 0o600 },
    );
    chmodSync(plistPath, 0o600);
    if (!noStart && typeof process.getuid === "function") {
      const target = `gui/${process.getuid()}`;
      launchctl(["bootout", target, plistPath], { quiet: true });
      launchctl(["enable", `${target}/${serviceLabel()}`]);
      launchctl(["bootstrap", target, plistPath]);
    }
    console.log(`Installed launchd service: ${plistPath}`);

    const watchdogPath = resolve(
      dirname(plistPath),
      `${watchdogLabel()}.plist`,
    );
    const watchdogSource = host.cliPath
      ? resolve(dirname(host.cliPath), "..", "scripts", "watchdog.sh")
      : workerPackagePath("scripts", "watchdog.sh");
    const watchdogScript = foundryStatePath("watchdog.sh");
    writeFileAtomic(watchdogScript, readFileSync(watchdogSource), {
      mode: 0o700,
      hardenParent: false,
    });
    writeFileSync(
      watchdogPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${watchdogLabel()}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xmlEscape(watchdogScript)}</string>
    <string>${xmlEscape(foundryStateRoot())}</string>
    <string>${xmlEscape(serviceLabel())}</string>
  </array>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logs.out)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logs.err)}</string>
</dict>
</plist>
`,
    );
    if (!noStart && typeof process.getuid === "function") {
      const target = `gui/${process.getuid()}`;
      launchctl(["bootout", target, watchdogPath], { quiet: true });
      launchctl(["enable", `${target}/${watchdogLabel()}`]);
      launchctl(["bootstrap", target, watchdogPath]);
    }
    console.log(`Installed watchdog: ${watchdogPath}`);
    return !noStart;
  },

  async reinstall(host, { stopDaemonProcess, installService }) {
    if (typeof process.getuid === "function") {
      launchctl(["bootout", `gui/${process.getuid()}`, launchdPlistPath()], {
        quiet: true,
      });
    }
    await stopDaemonProcess();
    installService([], { ...host, keepSettings: true });
    return true;
  },

  uninstall() {
    const plistPath = launchdPlistPath();
    const watchdogPath = resolve(
      dirname(plistPath),
      `${watchdogLabel()}.plist`,
    );
    for (const path of [watchdogPath, plistPath]) {
      if (typeof process.getuid === "function") {
        launchctl(["bootout", `gui/${process.getuid()}`, path]);
      }
      if (existsSync(path)) rmSync(path);
    }
    console.log(`Removed launchd service: ${plistPath}`);
  },

  printStatus() {
    const plistPath = launchdPlistPath();
    console.log(
      `Service: ${existsSync(plistPath) ? plistPath : "not installed"}`,
    );
    if (existsSync(plistPath) && typeof process.getuid === "function") {
      const result = spawnSync(
        "launchctl",
        ["print", `gui/${process.getuid()}/${serviceLabel()}`],
        { encoding: "utf8" },
      );
      console.log(`Launchd: ${result.status === 0 ? "loaded" : "not loaded"}`);
    }
  },
};
