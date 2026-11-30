// Exercise the release commands in Windows PowerShell, outside the checkout.
// Only Foundry's scoped packages and pairing calls are served by the fixture;
// npm still downloads the real public dependencies.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
const [serverArg, npmArg] = process.argv.slice(2);
const serverDir = resolve(serverArg);
const npmDir = resolve(npmArg);
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
const release = readJSON(join(serverDir, "release.json"));
const names = ["protocol", "worker"];
const published = names.map((kind) => {
  const { version } = readJSON(
    new URL(`../packages/${kind}/package.json`, import.meta.url),
  );
  const file = `bd777-foundry-${kind}-${version}.tgz`;
  // pnpm rewrites workspace dependencies in the packed manifest.
  const manifest = JSON.parse(
    execFileSync(
      "tar.exe",
      ["-xOf", join(npmDir, file), "package/package.json"],
      {
        encoding: "utf8",
      },
    ),
  );
  return { ...manifest, file };
});
const npmVersion = published[1].version;
const packagePath = "/api/worker/packages";
const token = "windows-test-pairing-token";
const requests = [];

const server = createServer(async (req, res) => {
  const path = decodeURIComponent(req.url);
  const json = (data) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  };
  const tarball = (dir, file) => {
    res.setHeader("Content-Type", "application/gzip");
    res.end(readFileSync(join(dir, file)));
  };

  if (path === "/server/api/worker/release") {
    requests.push(path);
    return json({
      source: "server",
      version: release.version,
      packages: release.packages.map(({ name, file }) => ({
        name,
        url: `${packagePath}/${file}`,
      })),
    });
  }
  if (path === "/npm/api/worker/release") {
    requests.push(path);
    return json({ source: "npm" });
  }
  if (path === "/healthz") {
    requests.push(path);
    return res.end("ok");
  }
  if (
    req.method === "POST" &&
    /^\/(npm|server)\/api\/daemon\/pair$/.test(path)
  ) {
    requests.push(path);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.token === token)
      return json({ deviceId: body.deviceId, credential: "fixture-device" });
    res.writeHead(401);
    return json({ error: "unexpected test token" });
  }
  for (const { name, file } of release.packages) {
    if (
      path === `/server${packagePath}/${file}` ||
      path === `/server${packagePath}/latest/${name.split("/").at(-1)}.tgz`
    )
      return tarball(serverDir, file);
  }
  for (const { file, ...pkg } of published) {
    if (path === `/registry/tarballs/${file}`) return tarball(npmDir, file);
    if (path === `/registry/${pkg.name}`)
      return json({
        name: pkg.name,
        "dist-tags": { latest: pkg.version },
        versions: {
          [pkg.version]: {
            ...pkg,
            dist: { tarball: `${origin}/registry/tarballs/${file}` },
          },
        },
      });
  }
  res.writeHead(404).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const root = mkdtempSync(join(tmpdir(), "foundry windows packages "));
const system32 = join(process.env.SystemRoot, "System32");
const powershell = join(
  system32,
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

async function run(script, { cwd, env } = {}) {
  const child = spawn(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

async function success(script, options) {
  const result = await run(`${script}\nexit $LASTEXITCODE`, options);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

const registryCommand = "npx.cmd -y @bd777/foundry-worker@latest";
const tarballCommand =
  'npx.cmd -y --prefer-offline "--package=$env:PROTOCOL_TARBALL" "--package=$env:WORKER_TARBALL" foundry-worker';
const localWorker = String.raw`& "$env:USERPROFILE\.foundry\bin\foundry-worker.cmd"`;

function profile(kind, gitDirectory) {
  const home = join(root, kind);
  const cwd = join(home, "empty");
  const appData = join(home, "AppData", "Roaming");
  const localAppData = join(home, "AppData", "Local");
  const temp = join(home, "Temp");
  for (const dir of [cwd, appData, localAppData, temp])
    mkdirSync(dir, { recursive: true });
  const npmrc = join(home, ".npmrc");
  writeFileSync(npmrc, `@bd777:registry=${origin}/registry/\n`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(path$|home$|foundry_|node_|npm_)/i.test(key),
    ),
  );
  return {
    cwd,
    env: {
      ...env,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      TEMP: temp,
      TMP: temp,
      PATH: [dirname(process.execPath), system32, gitDirectory]
        .filter(Boolean)
        .join(delimiter),
      npm_config_userconfig: npmrc,
      npm_config_cache: join(localAppData, "npm-cache"),
      TEST_SERVER: `${origin}/${kind === "npm" ? "npm" : "server"}`,
      TEST_PAIRING_TOKEN: token,
      TEST_WORKSPACE: join(home, "A workspace with spaces"),
    },
  };
}

function checkVersion(stdout, version) {
  assert.equal(stdout.split(/\r?\n/).at(-1), version);
}

async function install(options, command, version, workspace = "") {
  const { env } = options;
  const route = new URL(env.TEST_SERVER).pathname;
  const from = requests.length;
  try {
    await success(
      `${command} install --server $env:TEST_SERVER --token $env:TEST_PAIRING_TOKEN --no-start ${workspace}`,
      options,
    );
    assert.ok(requests.slice(from).includes(`${route}/api/daemon/pair`));
    checkVersion(await success(`${localWorker} --version`, options), version);
    assert.match(
      await success(`${localWorker} status`, options),
      /Task Scheduler: ready/,
    );
    if (workspace)
      assert.ok(
        existsSync(join(env.TEST_WORKSPACE, ".foundry", "workspace.json")),
      );
  } finally {
    const state = join(env.USERPROFILE, ".foundry");
    if (existsSync(join(state, "bin", "foundry-worker.cmd"))) {
      await success(`${localWorker} uninstall`, options);
      assert.match(
        await success(`${localWorker} status`, options),
        /Service: not installed/,
      );
    }
    // Run purge from the npm cache so cmd.exe keeps its running batch file.
    if (existsSync(state)) {
      await success(`${command} uninstall --purge`, options);
      assert.ok(!existsSync(state), "purge removes the disposable state root");
    }
  }
}

try {
  const gitDirectory = dirname(
    await success("(Get-Command git.exe -ErrorAction Stop).Source; exit 0"),
  );

  const file = profile("file", gitDirectory);
  for (const [i, variable] of ["PROTOCOL_TARBALL", "WORKER_TARBALL"].entries())
    file.env[variable] = join(serverDir, release.packages[i].file);
  checkVersion(
    await success(`${tarballCommand} --version`, file),
    release.version,
  );
  console.log("PASS: npx.cmd with both Server tarballs as local files");

  const served = profile("server", gitDirectory);
  served.env.PROTOCOL_TARBALL = `${served.env.TEST_SERVER}${packagePath}/latest/foundry-protocol.tgz`;
  served.env.WORKER_TARBALL = `${served.env.TEST_SERVER}${packagePath}/latest/foundry-worker.tgz`;
  await install(
    served,
    tarballCommand,
    release.version,
    "--workspace $env:TEST_WORKSPACE",
  );
  console.log(
    "PASS: Server URL install, workspace path with spaces, status and uninstall",
  );

  const npm = profile("npm", gitDirectory);
  checkVersion(await success(`${registryCommand} --version`, npm), npmVersion);
  await install(npm, registryCommand, npmVersion);
  console.log("PASS: npm @latest bootstrap and install, status and uninstall");

  const missingGit = profile("missing-git");
  const before = requests.length;
  const refusal = await run(
    `${registryCommand} install --server $env:TEST_SERVER --token $env:TEST_PAIRING_TOKEN\nexit $LASTEXITCODE`,
    missingGit,
  );
  assert.equal(refusal.code, 1, refusal.stdout + refusal.stderr);
  assert.match(
    refusal.stderr,
    /Install Git for Windows and make sure git is on PATH/,
  );
  assert.equal(
    requests.length,
    before,
    "preflight must run before contacting Foundry",
  );
  assert.ok(
    !existsSync(join(missingGit.env.USERPROFILE, ".foundry", "runtime")),
  );
  console.log("PASS: missing Git reported before any Foundry request");
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
