import { execFile } from "node:child_process";

export function execServiceCommand(
  bin: string,
  args: string[],
  timeout = 15_000,
): Promise<string> {
  return new Promise((done, reject) =>
    execFile(bin, args, { timeout }, (error, stdout, stderr) =>
      error
        ? reject(
            new Error(
              `${bin} ${args[0]} failed: ${stderr.trim() || String(error.code ?? "unknown error")}`,
            ),
          )
        : done(stdout),
    ),
  );
}
