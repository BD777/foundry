import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { win32 } from "node:path";
import { windowsPowerShell } from "../platform/process/windows-job.js";
import {
  windowsCuaBinary,
  windowsCuaHome,
  windowsCuaRelease,
} from "./cua-driver-windows.js";
import { execBounded, findOnPath } from "./exec.js";

const repo = "https://github.com/trycua/cua";
const tag = `cua-driver-rs-v${windowsCuaRelease.version}`;
const releaseUrl = `${repo}/releases/download/${tag}`;

export async function installWindowsCuaDriver(
  env: NodeJS.ProcessEnv,
): Promise<string> {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("cua-driver installation requires Windows x64");
  const home = windowsCuaHome(env);
  await mkdir(home, { recursive: true });
  const work = win32.join(home, `install-${randomUUID()}`);
  await mkdir(work);
  const archive = win32.join(work, windowsCuaRelease.asset);
  const extracted = win32.join(work, "extracted");
  const download = async (asset: string, destination: string) => {
    const [command, args] = windowsPowerShell(
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; " +
        "Invoke-WebRequest -UseBasicParsing -Uri $env:FOUNDRY_CUA_URL -OutFile $env:FOUNDRY_CUA_DEST",
    );
    const result = await execBounded(command, args, {
      env: {
        ...env,
        FOUNDRY_CUA_URL: `${releaseUrl}/${asset}`,
        FOUNDRY_CUA_DEST: destination,
      },
      timeoutMs: 120_000,
      maxOutputBytes: 4096,
    });
    if (result.code !== 0)
      throw new Error(
        `Could not download ${asset}: ${result.stderr.trim() || (result.timedOut ? "timed out" : "download failed")}`,
      );
  };
  try {
    await download(windowsCuaRelease.asset, archive);
    const hash = createHash("sha256");
    for await (const data of createReadStream(archive)) hash.update(data);
    if (hash.digest("hex") !== windowsCuaRelease.sha256)
      throw new Error(
        "The cua-driver archive does not match the pinned SHA-256",
      );

    // Upstream permits SHA-256 verification when cosign is unavailable.
    // Windows Authenticode is required either way.
    const cosign = findOnPath("cosign", env, "win32");
    if (cosign) {
      const bundle = `${archive}.sigstore.json`;
      await download(`${windowsCuaRelease.asset}.sigstore.json`, bundle);
      const signature = await execBounded(
        cosign,
        [
          "verify-blob",
          "--bundle",
          bundle,
          "--certificate-identity",
          `${repo}/.github/workflows/cd-rust-cua-driver.yml@refs/tags/${tag}`,
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          archive,
        ],
        { env, timeoutMs: 120_000, maxOutputBytes: 4096 },
      );
      if (signature.code !== 0)
        throw new Error(
          `The cua-driver Sigstore signature did not verify: ${signature.stderr.trim()}`,
        );
    }

    const [command, args] = windowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($env:FOUNDRY_CUA_ARCHIVE, $env:FOUNDRY_CUA_EXTRACTED)
foreach ($file in Get-ChildItem -LiteralPath $env:FOUNDRY_CUA_EXTRACTED -Recurse -File -Filter *.exe) {
  $signature = Get-AuthenticodeSignature -FilePath $file.FullName
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN="?Cua AI, Inc\."?') {
    throw "Invalid Cua AI Authenticode signature for $($file.Name): $($signature.Status)"
  }
}
if (-not (Test-Path -LiteralPath (Join-Path $env:FOUNDRY_CUA_EXTRACTED 'cua-driver.exe') -PathType Leaf)) {
  throw 'The verified archive did not contain cua-driver.exe'
}
`);
    const result = await execBounded(command, args, {
      env: {
        ...env,
        FOUNDRY_CUA_ARCHIVE: archive,
        FOUNDRY_CUA_EXTRACTED: extracted,
      },
      timeoutMs: 120_000,
      maxOutputBytes: 4096,
    });
    if (result.code !== 0)
      throw new Error(
        `Could not stage cua-driver: ${result.stderr.trim() || "extraction or signature verification failed"}`,
      );
    const destination = win32.dirname(windowsCuaBinary(env));
    // Preserve a previous installation if publication fails, for example
    // because a lease still has the executable open.
    const previous = win32.join(work, "previous");
    const backedUp = await rename(destination, previous).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    try {
      await rename(extracted, destination);
    } catch (error) {
      if (backedUp) {
        try {
          await rename(previous, destination);
        } catch {
          const recovery = win32.join(home, `recovery-${randomUUID()}`);
          await rename(previous, recovery);
          throw new Error(
            `Could not publish cua-driver; the previous installation is at ${recovery}`,
          );
        }
      }
      throw error;
    }
    return `Installed cua-driver ${windowsCuaRelease.version}; verified SHA-256${cosign ? ", Sigstore" : ""} and Authenticode.`;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
