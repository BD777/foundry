import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsPowerShell } from "../../platform/process/windows-job.js";
import { execBounded } from "../exec.js";
import { ProviderError } from "../provider.js";
import type { ImageEncoder } from "./cua-driver.js";

export const windowsJpegEncoder: ImageEncoder = async (image, mimeType) => {
  if (mimeType !== "image/png")
    throw new ProviderError(
      "backend_unsupported",
      "The Windows driver did not return a PNG screenshot",
    );
  const folder = await mkdtemp(join(tmpdir(), "foundry-shot-"));
  const source = join(folder, "in.png");
  const destination = join(folder, "out.jpg");
  try {
    await writeFile(source, image);
    const [command, args] = windowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$bitmap = [Drawing.Image]::FromFile($env:FOUNDRY_CUA_PNG)
try {
  $codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
  $options = New-Object Drawing.Imaging.EncoderParameters 1
  try {
    $options.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]75)
    $bitmap.Save($env:FOUNDRY_CUA_JPEG, $codec, $options)
  } finally { $options.Dispose() }
} finally { $bitmap.Dispose() }
`);
    const result = await execBounded(command, args, {
      env: {
        ...process.env,
        FOUNDRY_CUA_PNG: source,
        FOUNDRY_CUA_JPEG: destination,
      },
      timeoutMs: 15_000,
      maxOutputBytes: 4096,
    });
    if (result.code !== 0)
      throw new ProviderError(
        "backend_error",
        `Could not encode the Windows screenshot: ${result.stderr.trim() || "encoder failed"}`,
      );
    return { data: await readFile(destination), mimeType: "image/jpeg" };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};
