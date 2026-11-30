// Installed browsers: one instance per browser family found, by file
// checks only (application bundles, PATH, fixed install folders and the
// Playwright download cache). Moved from resource-pool.ts; what sessions
// are told is unchanged (discoverBrowsers).

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { windowsEnv } from "../../platform/windows.js";
import { findOnPath, isExecutableFile } from "../exec.js";
import {
  resourcePlatform,
  type DetectedInstance,
  type Detector,
  type DeviceResource,
} from "../detector.js";

interface BrowserFamily {
  id: string;
  name: string;
  /** Executables inside an application bundle, under /Applications. */
  mac: string[];
  /** Commands looked up on PATH (Linux and other Unix). */
  commands: string[];
  /** Fixed Linux install locations outside PATH. */
  linux: string[];
  /** Paths under Program Files / LocalAppData. */
  windows: string[];
  /** Executable names of its processes, including helpers, by prefix. */
  processes: string[];
  /** Also look in Playwright's browser cache (browsers other tools downloaded). */
  playwright?: boolean;
}

const browserFamilies: BrowserFamily[] = [
  {
    id: "google-chrome",
    name: "Google Chrome",
    mac: ["Google Chrome.app/Contents/MacOS/Google Chrome"],
    commands: ["google-chrome", "google-chrome-stable"],
    linux: ["/opt/google/chrome/chrome"],
    windows: ["Google\\Chrome\\Application\\chrome.exe"],
    processes: ["chrome", "Google Chrome"],
  },
  {
    id: "google-chrome-canary",
    name: "Google Chrome Canary",
    mac: ["Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"],
    commands: [],
    linux: [],
    windows: [],
    processes: ["Google Chrome Canary"],
  },
  {
    id: "chromium",
    name: "Chromium",
    mac: ["Chromium.app/Contents/MacOS/Chromium"],
    commands: ["chromium", "chromium-browser"],
    linux: ["/snap/bin/chromium"],
    windows: [],
    processes: ["chromium", "Chromium"],
  },
  {
    id: "microsoft-edge",
    name: "Microsoft Edge",
    mac: ["Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    commands: ["microsoft-edge", "microsoft-edge-stable"],
    linux: ["/opt/microsoft/msedge/msedge"],
    windows: ["Microsoft\\Edge\\Application\\msedge.exe"],
    processes: ["msedge", "Microsoft Edge"],
  },
  {
    id: "brave",
    name: "Brave",
    mac: ["Brave Browser.app/Contents/MacOS/Brave Browser"],
    commands: ["brave-browser"],
    linux: ["/opt/brave.com/brave/brave"],
    windows: ["BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
    processes: ["brave", "Brave Browser"],
  },
  {
    id: "playwright-chromium",
    name: "Chromium (Playwright)",
    mac: [],
    commands: [],
    linux: [],
    windows: [],
    processes: ["chrome", "Chromium", "Google Chrome for Testing"],
    playwright: true,
  },
  {
    id: "firefox",
    name: "Firefox",
    mac: ["Firefox.app/Contents/MacOS/firefox"],
    commands: ["firefox"],
    linux: [],
    windows: ["Mozilla Firefox\\firefox.exe"],
    processes: ["firefox"],
  },
];

/**
 * Chromium builds in Playwright's browser cache, newest first. Tools on the
 * device (Playwright, agent browsers) may have downloaded them already.
 */
function playwrightChromiumPaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  listDirectory: (path: string) => string[],
): string[] {
  const home = env.HOME || homedir();
  const windowsRoot =
    windowsEnv(env, "LOCALAPPDATA") ??
    win32.join(windowsEnv(env, "USERPROFILE") ?? home, "AppData", "Local");
  const root =
    (platform === "win32"
      ? windowsBrowserRoot(windowsEnv(env, "PLAYWRIGHT_BROWSERS_PATH"))
      : env.PLAYWRIGHT_BROWSERS_PATH) ||
    (platform === "darwin"
      ? join(home, "Library", "Caches", "ms-playwright")
      : platform === "win32"
        ? win32.join(
            windowsBrowserRoot(windowsRoot) ?? windowsRoot,
            "ms-playwright",
          )
        : join(home, ".cache", "ms-playwright"));
  let builds: string[];
  try {
    builds = listDirectory(root)
      .filter((name) =>
        (platform === "win32" ? /^chromium-\d+$/i : /^chromium-\d+$/).test(
          name,
        ),
      )
      .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
  } catch {
    return [];
  }
  const inside =
    platform === "darwin"
      ? [
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ]
      : platform === "win32"
        ? ["chrome-win/chrome.exe", "chrome-win64/chrome.exe"]
        : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  return builds.flatMap((build) =>
    inside.map((path) =>
      (platform === "win32" ? win32.join : join)(root, build, path),
    ),
  );
}

function windowsBrowserRoot(path: string | undefined): string | undefined {
  const root = path?.trim().replace(/^"(.*)"$/, "$1");
  return root && win32.isAbsolute(root) && win32.parse(root).root.length >= 3
    ? win32.normalize(root)
    : undefined;
}

function browserPaths(
  family: BrowserFamily,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  isFile: (path: string) => boolean,
  listDirectory: (path: string) => string[],
): string[] {
  if (family.playwright)
    return playwrightChromiumPaths(platform, env, listDirectory);
  if (platform === "darwin")
    return ["/Applications", join(homedir(), "Applications")].flatMap((root) =>
      family.mac.map((path) => join(root, path)),
    );
  if (platform === "win32") {
    const roots = [
      "LOCALAPPDATA",
      "ProgramW6432",
      "ProgramFiles",
      "ProgramFiles(x86)",
    ]
      .map((name) => windowsBrowserRoot(windowsEnv(env, name)))
      .filter((root): root is string => root !== undefined);
    const installed = roots.flatMap((root) =>
      family.windows.map((path) => win32.join(root, path)),
    );
    if (installed.some(isFile)) return installed;
    const onPath = family.windows
      .map((path) =>
        findOnPath(
          win32.basename(path, ".exe"),
          env,
          platform,
          (candidate) => /\.exe$/i.test(candidate) && isFile(candidate),
        ),
      )
      .find(Boolean);
    return onPath ? [onPath] : [];
  }
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  return [
    ...family.commands.flatMap((command) =>
      dirs.map((dir) => join(dir, command)),
    ),
    ...family.linux,
  ];
}

/** Installed browsers, one resource per browser family found. */
export function discoverBrowsers(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFile = platform === "win32"
    ? (path: string) => isExecutableFile(path, platform)
    : existsSync,
  listDirectory = (path: string) => readdirSync(path),
): DeviceResource[] {
  const resources: DeviceResource[] = [];
  for (const family of browserFamilies) {
    const path = browserPaths(
      family,
      platform,
      env,
      isFile,
      listDirectory,
    ).find(isFile);
    if (!path) continue;
    resources.push({
      id: `browser:${family.id}`,
      kind: "browser",
      name: family.name,
      available: true,
      attributes: { path },
    });
  }
  return resources;
}

/** Executable name prefixes of every browser family's processes. */
export const browserProcessNames = browserFamilies.flatMap(
  (family) => family.processes,
);

export const browserDetector: Detector = {
  id: "browser",
  version: 1,
  type: "browser",
  platforms: ["darwin", "linux", "win32"],
  intervalMs: 10 * 60_000,
  timeoutMs: 3000,
  async detect({ platform, env }) {
    return discoverBrowsers(platform, env).map((browser): DetectedInstance => ({
      key: `browser/${browser.id.replace(/^browser:/, "")}`,
      type: "browser",
      platform: resourcePlatform(platform),
      name: browser.name,
      readiness: { ready: true, level: "installed" },
      details: browser.attributes,
    }));
  },
};
