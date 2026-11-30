// Invoked by a session's .cmd launcher. The first process returns a CDP
// endpoint and exits. Its detached child owns the browser's Job Object until
// the browser exits or the Worker revokes this session's lease.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  spawnWindowsJob,
  windowsJob,
  windowsPowerShell,
} from "../platform/process/windows-job.js";
import { errorMessage } from "../platform/utils.js";
import {
  windowsBrowserLeaseRoot,
  windowsBrowserPolicyKeys,
  type WindowsBrowserLaunch,
} from "./windows-browser-leases.js";

const [encoded, mode = "--headless", owner] = process.argv.slice(2);
const startupTimeout = 30_000;

type LaunchResult = { endpoint: string } | { error: string };

async function startBrowser(): Promise<void> {
  const child = spawn(
    process.execPath,
    [process.argv[1]!, encoded!, mode, "owner"],
    {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const timer = setTimeout(() => child.kill(), startupTimeout + 5_000);
  try {
    const result = await new Promise<LaunchResult>((resolve, reject) => {
      child.once("message", (message: LaunchResult) => resolve(message));
      child.once("error", reject);
      child.once("exit", () =>
        reject(
          new Error(
            "Windows browser launcher exited before reporting its endpoint",
          ),
        ),
      );
    });
    if ("error" in result) throw new Error(result.error);
    console.log(result.endpoint);
  } finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
}

function report(result: LaunchResult): void {
  if (process.connected) process.send!(result, () => undefined);
}

function cdpEndpoint(profile: string): string | undefined {
  try {
    const [port, path] = readFileSync(
      join(profile, "DevToolsActivePort"),
      "utf8",
    ).split(/\r?\n/);
    if (
      port &&
      /^[0-9]{1,5}$/.test(port) &&
      Number(port) > 0 &&
      Number(port) <= 65535 &&
      path &&
      /^\/devtools\/browser\/[0-9a-f-]+$/i.test(path)
    )
      return `http://127.0.0.1:${port}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

// Mandatory browser policy can override --user-data-dir. Read only the
// relevant registry setting names, before starting any browser process.
async function requireIsolatedProfile(
  browser: WindowsBrowserLaunch["browser"],
): Promise<void> {
  const keys = windowsBrowserPolicyKeys[browser].map(
    (key) => `'SOFTWARE\\Policies\\${key}'`,
  );
  const [command, args] = windowsPowerShell(`
    $ErrorActionPreference = 'Stop'
    foreach ($hive in @('LocalMachine', 'CurrentUser')) {
      foreach ($view in @('Registry64', 'Registry32')) {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
          foreach ($path in @(${keys.join(", ")})) {
            $key = $base.OpenSubKey($path)
            if ($key) {
              try {
                if ($key.GetValueNames() -contains 'UserDataDir') { 'configured'; exit }
              } finally { $key.Dispose() }
            }
          }
        } finally { $base.Dispose() }
      }
    }
    'clear'
  `);
  const { stdout } = await promisify(execFile)(command, args, {
    windowsHide: true,
    timeout: 5000,
  });
  if (stdout.trim() !== "clear")
    throw new Error(
      "Browser policy UserDataDir prevents using an isolated Foundry profile",
    );
}

async function ownBrowser(): Promise<void> {
  const config = JSON.parse(
    Buffer.from(encoded!, "base64url").toString("utf8"),
  ) as WindowsBrowserLaunch;
  const lease = join(
    windowsBrowserLeaseRoot(config.scratch),
    `${process.pid}-${randomUUID()}-${config.browser}.lease`,
  );
  writeFileSync(lease, "", { flag: "wx" });
  try {
    if (!existsSync(config.generation))
      throw new Error("This session's browser lease expired");
    await requireIsolatedProfile(config.browser);
    if (!existsSync(config.generation))
      throw new Error("This session's browser lease expired");
    const profile = mkdtempSync(join(config.scratch, "chromium-"));
    // Chromium's Windows startup may fall back to its default profile if
    // its path routines cannot resolve the supplied directory.
    if (profile.length >= 248)
      throw new Error(
        "The Foundry scratch path is too long for an isolated browser profile",
      );
    await runBrowser(config, profile);
  } finally {
    rmSync(lease, { force: true });
  }
}

async function runBrowser(
  config: WindowsBrowserLaunch,
  profile: string,
): Promise<void> {
  const child = spawnWindowsJob(
    config.executable,
    [
      ...(mode === "--headed" ? [] : ["--headless=new"]),
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      // Keep the browser in the job even when launched from an elevated CI shell.
      "--do-not-de-elevate",
      "--edge-skip-compat-layer-relaunch",
      "about:blank",
    ],
    { cwd: config.scratch, stdio: ["ignore", "ignore", "pipe"] },
    true,
  );

  let done = false;
  let failure: Error | undefined;
  let diagnostic = "";
  child.on("error", (error) => {
    failure = error;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-2048);
  });
  const job = windowsJob(child);
  if (!job) {
    const error = await new Promise<Error>((resolve) =>
      child.once("error", resolve),
    );
    throw error;
  }
  void job.closed.then(
    () => {
      done = true;
    },
    (error: Error) => {
      failure = error;
      done = true;
    },
  );
  let endpoint: string | undefined;
  const deadline = Date.now() + startupTimeout;
  try {
    while (existsSync(config.generation) && !done && !failure) {
      if (!endpoint) {
        if (!process.connected)
          throw new Error("The browser launch request was canceled");
        endpoint = cdpEndpoint(profile);
        if (endpoint) report({ endpoint });
        else if (Date.now() >= deadline)
          throw new Error("The browser did not open its CDP endpoint");
      }
      await delay(100);
    }
    if (!endpoint) {
      throw (
        failure ??
        new Error(
          diagnostic.trim() ||
            "The browser stopped before its CDP endpoint was ready",
        )
      );
    }
  } finally {
    job.stop();
    await job.closed;
  }
}

async function main(): Promise<void> {
  if (
    process.platform !== "win32" ||
    !encoded ||
    !["--headless", "--headed"].includes(mode ?? "")
  )
    throw new Error(
      "Run this Windows browser launcher with optional --headless or --headed",
    );
  if (owner === "owner") await ownBrowser();
  else await startBrowser();
}

// Keep the job owner's cancellation independent of the request process after
// readiness. On unexpected owner exit its Job Object holder sees pipe EOF.
void main().catch((error) => {
  if (owner === "owner") report({ error: errorMessage(error) });
  else console.error(errorMessage(error));
  process.exitCode = 1;
});
