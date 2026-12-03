import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const quote = (argument: string) =>
  "'" + argument.replaceAll("'", "'\\''") + "'";

/**
 * agy exposes the login email through its documented TUI status line.
 * Run an idle CLI with per-invocation settings and save only identity fields.
 */
export async function readAntigravityIdentity(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<{ accountLabel?: string; plan?: string }> {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin") return {};
  const directory = await mkdtemp(join(tmpdir(), "foundry-agy-identity-"));
  const identityPath = join(directory, "identity.json");
  try {
    const reader = [
      "const fs = require('node:fs');",
      "const { email, plan_tier } = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "if (typeof email === 'string' && email) {",
      "  fs.writeFileSync(process.argv[1], JSON.stringify({ email, plan: plan_tier }), { mode: 0o600 });",
      "}",
    ].join("\n");
    const statusLine = [process.execPath, "-e", reader, identityPath]
      .map(quote)
      .join(" ");
    const settings = JSON.stringify({
      statusLine: { type: "command", command: statusLine, enabled: true },
    });
    const argv = [command, "--settings", settings];
    const args =
      platform === "linux"
        ? ["-q", "-c", "exec " + argv.map(quote).join(" "), "/dev/null"]
        : ["-q", "/dev/null", ...argv];
    // An idle TUI remains open until the deadline. Output can include account
    // details, so consume it locally and return only the parsed fields.
    await exec("script", args, {
      cwd: directory,
      env: { ...env, SHELL: "/bin/sh", TERM: "xterm-256color" },
      timeout: 6000,
      maxBuffer: 512 * 1024,
    }).catch(() => {});
    const result = JSON.parse(await readFile(identityPath, "utf8"));
    if (
      typeof result.email !== "string" ||
      !/^[^\s@]+@[^\s@]+$/.test(result.email)
    )
      return {};
    return {
      accountLabel: result.email.slice(0, 254),
      ...(typeof result.plan === "string" && result.plan
        ? { plan: result.plan.slice(0, 64) }
        : {}),
    };
  } catch {
    return {};
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
