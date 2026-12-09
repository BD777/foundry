import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { removeTreeWhenReleased } from "./tree-cleanup.mjs";
import { windowsShimInvocation } from "../dist/platform/windows.js";
import { discoverBrowsers } from "../dist/resources/detectors/browser.js";
import {
  reclaimSessionResources,
  sessionBrowserEnvironment,
  sessionBrowserToolEnvironment,
} from "../dist/resources/resource-pool.js";
import {
  reclaimWindowsBrowserLeases,
  windowsBrowserLauncherSource,
  windowsBrowserLeaseRoot,
  writeWindowsBrowserLaunchers,
} from "../dist/resources/windows-browser-leases.js";

const exec = promisify(execFile);

test("Windows browser discovery handles install roots, PATHEXT and the newest Chromium build", () => {
  const env = {
    localappdata: '"C:\\Users\\Test User\\AppData\\Local"',
    PROGRAMW6432: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    Path: '"D:\\Browser Tools"',
    Pathext: ".COM;.CMD;.EXE",
  };
  const files = [
    "C:\\Users\\Test User\\AppData\\Local\\Google\\Chrome\\Application\\Chrome.EXE",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Users\\Test User\\AppData\\Local\\ms-playwright\\Chromium-10124\\chrome-win64\\chrome.exe",
    "C:\\Users\\Test User\\AppData\\Local\\ms-playwright\\chromium-9980\\chrome-win\\chrome.exe",
    "D:\\Browser Tools\\brave.cmd",
    "D:\\Browser Tools\\brave.exe",
  ];
  const isFile = (path) =>
    files.some((file) => file.toLowerCase() === path.toLowerCase());
  const list = (path) => {
    assert.equal(path, "C:\\Users\\Test User\\AppData\\Local\\ms-playwright");
    return [
      "chromium-9980",
      "Chromium-10124",
      "chromium-10125",
      "chromium_headless_shell-10126",
    ];
  };
  const discovered = discoverBrowsers("win32", env, isFile, list);
  assert.deepEqual(
    discovered.map(({ id, attributes }) => [id, attributes.path]),
    [
      ["browser:google-chrome", files[0].replace("Chrome.EXE", "chrome.exe")],
      ["browser:microsoft-edge", files[2]],
      ["browser:brave", files[6]],
      ["browser:playwright-chromium", files[3]],
    ],
  );
  assert.equal(
    discoverBrowsers("win32", env, (path) => path === files[1], list)[0]
      .attributes.path,
    files[1],
  );
});

test("Windows launcher quotes cmd paths and carries the browser configuration as data", () => {
  const config = {
    browser: "google-chrome",
    executable: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    scratch: "D:\\Foundry %! & 浏览器",
    generation: "D:\\Foundry %! & 浏览器\\active",
  };
  const source = windowsBrowserLauncherSource(
    config,
    "C:\\Node %test% & !\\node.exe",
    "D:\\Foundry Worker\\launch.js",
  );
  const command = source.split("\r\n")[2];
  const encoded = command.match(
    /^"C:\\Node %%test%% & !\\node\.exe" "D:\\Foundry Worker\\launch\.js" ([\w-]+) %\*$/,
  )[1];
  assert.match(source, /setlocal DisableDelayedExpansion/);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url")), config);
});

test("Windows launcher publication and cleanup are scoped to the session scratch directory", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "foundry-browser-unit-"));
  t.after(() => removeTreeWhenReleased(scratch));
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  const browsers = [
    {
      id: "browser:google-chrome",
      attributes: { path: "C:\\Chrome\\chrome.exe" },
    },
    { id: "browser:firefox", attributes: { path: "C:\\Firefox\\firefox.exe" } },
  ];
  const first = writeWindowsBrowserLaunchers(scratch, bin, browsers);
  assert.deepEqual(first, {
    "browser:google-chrome": join(bin, "google-chrome.cmd"),
  });
  const root = windowsBrowserLeaseRoot(scratch);
  const [oldGeneration] = readdirSync(root);
  assert.match(oldGeneration, /^active-/);
  assert.deepEqual(writeWindowsBrowserLaunchers(scratch, bin, browsers), first);
  assert.equal(readdirSync(root).length, 2);
  assert.deepEqual(await reclaimWindowsBrowserLeases(scratch), []);
  assert.deepEqual(readdirSync(root), []);
});

test(
  "Windows session launcher drives Chromium over CDP and reclaims its entire job",
  {
    skip: process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true",
    timeout: 120_000,
  },
  async (t) => {
    assert.ok(
      process.env.WORKER_TEST_PLAYWRIGHT_MODULE,
      "Windows CI must provide the installed Playwright module",
    );
    const { chromium } = await import(
      pathToFileURL(process.env.WORKER_TEST_PLAYWRIGHT_MODULE).href
    );
    const resources = discoverBrowsers();
    const resource = resources.find(
      ({ id }) => id === "browser:playwright-chromium",
    );
    assert.ok(
      resource,
      "the Playwright Chromium installed by CI was discovered",
    );

    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end(
        "<button onclick=\"document.querySelector('output').textContent = 'Clicked locally'\">Click me</button><output>Ready</output>",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}`;

    const scratch = mkdtempSync(join(tmpdir(), "browser tools % ! & "));
    const priorTemp = process.env.TEMP;
    process.env.TEMP = scratch;
    const sessions = ["win-browser-fixture", "win-browser-neighbor"];
    let environments;
    try {
      environments = sessions.map((id) =>
        sessionBrowserEnvironment(id, resources),
      );
    } finally {
      if (priorTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = priorTemp;
    }
    // The browsers' profiles live under scratch: disconnect first, have the
    // sessions' browsers (and their jobs) reclaimed, then wait out the
    // handles Windows holds while they exit.
    const connections = [];
    t.after(async () => {
      await Promise.allSettled(
        connections.map((connection) => connection.close()),
      );
      await Promise.all(sessions.map(reclaimSessionResources));
      await removeTreeWhenReleased(scratch);
    });

    const launch = async (environment) => {
      assert.ok(environment.FOUNDRY_BROWSER_BIN.startsWith(scratch));
      const launcher = join(
        environment.FOUNDRY_BROWSER_BIN,
        "playwright-chromium.cmd",
      );
      const invocation = windowsShimInvocation(launcher, ["--headless"]);
      const { stdout } = await exec(invocation.command, invocation.args, {
        env: invocation.env,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        windowsHide: true,
        timeout: 40_000,
      });
      const endpoint = stdout.trim();
      assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
      return endpoint;
    };
    assert.deepEqual(
      sessionBrowserToolEnvironment({}, sessions[0], resources),
      {},
    );
    const endpoint = await launch(environments[0]);
    const neighborEndpoint = await launch(environments[1]);
    assert.notEqual(endpoint, neighborEndpoint);
    const browser = await chromium.connectOverCDP(endpoint);
    connections.push(browser);
    const neighbor = await chromium.connectOverCDP(neighborEndpoint);
    connections.push(neighbor);

    const context = browser.contexts()[0];
    const page = context.pages()[0];
    await page.goto(url);
    await page.getByRole("button", { name: "Click me" }).click();
    assert.equal(await page.locator("output").innerText(), "Clicked locally");
    await context.addCookies([{ name: "isolated", value: "yes", url }]);
    assert.deepEqual(await neighbor.contexts()[0].cookies(url), []);

    const screenshotPath = join(scratch, "fixture.png");
    await page.screenshot({ path: screenshotPath });
    assert.equal(readFileSync(screenshotPath).subarray(1, 4).toString(), "PNG");

    const cdp = await browser.newBrowserCDPSession();
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    assert.ok(processInfo.some(({ type }) => type === "browser"));
    assert.ok(processInfo.some(({ type }) => type === "renderer"));
    const disconnected = once(browser, "disconnected");
    assert.deepEqual(await reclaimSessionResources(sessions[0]), [
      "playwright-chromium",
    ]);
    await disconnected;
    for (const { id } of processInfo)
      assert.throws(
        () => process.kill(id, 0),
        { code: "ESRCH" },
        `browser process ${id} survived session cleanup`,
      );
    assert.ok(neighbor.isConnected());
    assert.equal(await neighbor.contexts()[0].pages()[0].title(), "");
    await assert.rejects(launch(environments[0]), /browser lease expired/);
  },
);
