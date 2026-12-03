import { AcpClient } from "../agent-runtime/acp-client.js";
import {
  antigravityKeyring,
  antigravityKeyringMessage,
} from "./antigravity-keyring.js";
import { tryMaintainRuntime } from "../agent-runtime/maintenance.js";
import {
  antigravityBinDir,
  antigravityInvocationWithProxy,
  bindAntigravityProfile,
  requireAntigravityLogin,
} from "./antigravity.js";
import {
  defaultSubscriptionProfileId,
  resolveProviderProxyEnv,
} from "../../platform/provider-proxy.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  NativeSignInRequestPayload,
  NativeSignInStep,
} from "@bd777/foundry-protocol";
import { resolveClaudeCommand, resolveCodexCommand } from "./native-cli.js";
import {
  spawnAgentProcess,
  stopAgentProcess,
} from "../../platform/process/agent-processes.js";
import { nativeCliInvocation } from "./native-invocation.js";
import { nativeLoginEnvironment } from "./native-login-environment.js";
import { clearNativeLoginHealth } from "./native-login.js";
import { foundryStatePath } from "../../platform/state-root.js";

/**
 * The official subscriptions' own sign-in, run on the device for its owner
 * (native_sign_in): Claude Code's claude.ai login (a page, then the code it
 * shows pasted back) and Codex's ChatGPT device code. The CLI signs in to the
 * configuration the worker's sessions use, and its token exchange leaves
 * from the device; the person opens the page in their own browser and the
 * server only relays the page and codes. Signing out is the CLI's logout.
 */

type OriginalRuntime = "claude" | "codex";
type Runtime = OriginalRuntime | "antigravity";

const waitForPageMs = 30_000;
const signInLifetimeMs = 15 * 60_000;

// eslint-disable-next-line no-control-regex
const ansi = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The page `claude auth login` asks the person to open; they paste a code back. */
export function parseClaudeLoginPage(output: string): string | undefined {
  return /(https:\/\/[^\s]+\/oauth\/authorize\?[^\s]+)/.exec(
    output.replace(ansi, ""),
  )?.[1];
}

/** The page and one-time code of `codex login --device-auth`. */
export function parseCodexDeviceCode(
  output: string,
): { url: string; code: string } | undefined {
  const text = output.replace(ansi, "");
  const url = /(https:\/\/auth\.openai\.com\/[^\s]*device[^\s]*)/.exec(
    text,
  )?.[1];
  const code = /one-time code[^\n]*\n\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/.exec(
    text,
  )?.[1];
  return url && code ? { url, code } : undefined;
}

export function parseAntigravityLoginPage(output: string): string | undefined {
  return /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s]+/.exec(
    output.replace(ansi, ""),
  )?.[0];
}

const runtimeName: Record<Runtime, string> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
};

/** The CLI's last words, never a URL with its state or a code in them. */
function failure(output: string, runtime: Runtime): string {
  if (runtime === "antigravity") {
    if (/keyring|keychain|secret service|dbus/i.test(output))
      return "Antigravity could not access the device's secure keyring.";
    if (/invalid|expired|denied/i.test(output))
      return "The Google sign-in code was rejected or expired.";
    return "The Antigravity CLI could not complete Google sign-in. Check the CLI and its access to the device keyring.";
  }
  const line =
    output
      .replace(ansi, "")
      .replace(/paste code here if prompted\s*>\s*/gi, "\n")
      .split("\n")
      .map((entry) => entry.trim())
      .filter(
        (entry) =>
          entry &&
          // The page's own lines: its link (with its state) and its code.
          !/one-time code|opening browser|expires in|didn.t open|visit:/i.test(
            entry,
          ) &&
          !/^[A-Z0-9]{4,}-[A-Z0-9]{4,}$/.test(entry) &&
          !/^https?:\/\/\S+$/.test(entry),
      )
      .at(-1) ?? "";
  // A reason may name an address; only its host, never a query, is kept.
  const reason = line.replace(/https?:\/\/[^\s)"']+/g, (address) => {
    try {
      return new URL(address).host;
    } catch {
      return "";
    }
  });
  return (reason || `${runtimeName[runtime]} could not sign in.`).slice(0, 300);
}

function command(runtime: OriginalRuntime): string {
  return runtime === "claude" ? resolveClaudeCommand() : resolveCodexCommand();
}

function environment(runtime: OriginalRuntime): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...nativeLoginEnvironment(runtime),
    // A token in the worker's environment would stand in for the login.
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_ACCESS_TOKEN: "",
    // The sign-in page opens in the person's own browser, not the device's.
    BROWSER: "true",
    NO_COLOR: "1",
  };
}

/**
 * A sign-in runs in its own process group and outlives a worker restart;
 * Claude Code's waits for a code forever. Its pid is kept so the next
 * worker, or the next attempt, ends it.
 */
const signInPidsPath = foundryStatePath("native-sign-ins.json");
const signInArgs: Record<OriginalRuntime, string[]> = {
  claude: ["auth", "login", "--claudeai"],
  codex: ["login", "--device-auth"],
};
const signOutArgs: Record<OriginalRuntime, string[]> = {
  claude: ["auth", "logout"],
  codex: ["logout"],
};

function signInPids(): Partial<Record<Runtime, number>> {
  try {
    const parsed = JSON.parse(readFileSync(signInPidsPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function recordSignInPid(runtime: Runtime, pid: number | undefined): void {
  const pids = signInPids();
  if (pid) pids[runtime] = pid;
  else delete pids[runtime];
  try {
    mkdirSync(dirname(signInPidsPath), { recursive: true });
    writeFileSync(signInPidsPath, JSON.stringify(pids), { mode: 0o600 });
  } catch {
    // Without the record a left sign-in ends only with its own timeout.
  }
}

/** Ends a sign-in an earlier worker left, if that pid is still one. */
function endLeftSignIn(runtime: Runtime): void {
  if (process.platform === "win32") return;
  const pid = signInPids()[runtime];
  if (!Number.isInteger(pid) || !pid || pid <= 1) return;
  const args = spawnSync("ps", ["-o", "args=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 5_000,
  }).stdout?.trim();
  if (
    runtime === "antigravity"
      ? args?.startsWith(
          join(antigravityBinDir(), "agy") + " acp --gemini-dir ",
        ) && args.endsWith(" --app-data-dir antigravity-cli --login")
      : args?.endsWith(signInArgs[runtime].join(" "))
  ) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  recordSignInPid(runtime, undefined);
}

/** Ends the sign-ins a previous worker process left running. */
export function reapNativeSignIns(): void {
  endLeftSignIn("antigravity");
  endLeftSignIn("claude");
  endLeftSignIn("codex");
}

type Step = Omit<NativeSignInStep, "operationId">;

/** The one sign-in of a runtime running on this device, if any. */
class NativeSignIn {
  operationId = "";
  profileId?: string;
  private releaseLogin?: () => void;
  private child: ChildProcess | undefined;
  private output = "";
  /** How much output there was when the person last sent a code. */
  private inputAt = -1;
  private exit: number | null | undefined;
  private expiry: NodeJS.Timeout | undefined;
  /** The page step begin answered; every later pending step repeats it. */
  private shown: Step | undefined;
  /** Where the output stood when the page showed: only later words say why it ended. */
  private shownAt = 0;
  /** How the last sign-in ended, kept a while so a lost answer can be asked again. */
  private ended: { operationId: string; step: Step; until: number } | undefined;
  /** Monotonic guard so a superseded async begin() never spawns after cancel/replacement. */
  private generation = 0;

  constructor(private readonly runtime: Runtime) {}

  async begin(operationId: string, profileId: string): Promise<Step> {
    this.cancel();
    const gen = ++this.generation;
    endLeftSignIn(this.runtime);
    this.profileId = profileId;
    let launch: { command: string; args: string[]; env: NodeJS.ProcessEnv };
    if (this.runtime === "antigravity") {
      const keyring = antigravityKeyring();
      if (keyring) {
        this.operationId = operationId;
        return this.end({
          status: "failed",
          error: antigravityKeyringMessage[keyring],
        });
      }
      const invocation = await antigravityInvocationWithProxy(profileId);
      if (gen !== this.generation) return { status: "expired" };
      const release = await tryMaintainRuntime("antigravity");
      if (gen !== this.generation) {
        release?.();
        return { status: "expired" };
      }
      if (!release)
        throw new Error(
          "Antigravity is active. Finish the current session before changing its login.",
        );
      this.releaseLogin = release;
      this.profileId = profileId;
      try {
        bindAntigravityProfile();
      } catch (error) {
        this.finish();
        throw error;
      }
      launch = {
        ...invocation,
        args: [...invocation.args, "--login"],
        env: { ...invocation.env, BROWSER: "true", NO_COLOR: "1" },
      };
    } else {
      const proxyEnv = await resolveProviderProxyEnv(
        defaultSubscriptionProfileId(this.runtime),
      );
      if (gen !== this.generation) return { status: "expired" };
      launch = {
        command: command(this.runtime),
        args: signInArgs[this.runtime],
        env: { ...environment(this.runtime), ...proxyEnv },
      };
    }
    const windows = process.platform === "win32";
    const invocation = nativeCliInvocation(
      launch.command,
      launch.args,
      launch.env,
    );
    const start = windows ? spawnAgentProcess : spawn;
    const child = start(invocation.command, invocation.args, {
      env: invocation.env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: windows,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so ending it ends whatever it started too.
      detached: !windows,
    });
    if (!windows) recordSignInPid(this.runtime, child.pid);
    this.operationId = operationId;
    this.child = child;
    this.output = "";
    this.inputAt = -1;
    this.shownAt = 0;
    this.ended = undefined;
    this.exit = undefined;
    // A cancelled sign-in's process can still report after the next began.
    const current = () => this.child === child;
    const take = (chunk: Buffer) => {
      if (current())
        this.output = (this.output + chunk.toString()).slice(-64 * 1024);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.stdin?.on("error", () => undefined);
    child.on("error", (error) => {
      if (!current()) return;
      this.output += `\n${error.message}`;
      this.exit = -1;
    });
    child.on("exit", (code) => {
      if (current()) this.exit = code ?? -1;
    });
    this.expiry = setTimeout(() => this.cancel(), signInLifetimeMs);
    this.expiry.unref?.();
    const started = Date.now();
    for (;;) {
      // A dismiss, or a newer begin, replaced this sign-in while it waited.
      if (!current()) return { status: "expired" };
      const step = this.page();
      if (step) {
        this.shown = step;
        this.shownAt = this.output.length;
        return step;
      }
      if (this.exit !== undefined) {
        const error = failure(this.output, this.runtime);
        this.finish();
        return { status: "failed", error };
      }
      if (Date.now() - started > waitForPageMs) {
        this.cancel();
        return {
          status: "failed",
          error: "The sign-in did not show its page in time.",
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  private page(): Step | undefined {
    const expiresAt = new Date(Date.now() + signInLifetimeMs).toISOString();
    if (this.runtime !== "codex") {
      const url =
        this.runtime === "antigravity"
          ? parseAntigravityLoginPage(this.output)
          : parseClaudeLoginPage(this.output);
      return url
        ? {
            status: "pending",
            verificationUrl: url,
            codeEntry: true,
            expiresAt,
          }
        : undefined;
    }
    const found = parseCodexDeviceCode(this.output);
    return found
      ? {
          status: "pending",
          verificationUrl: found.url,
          userCode: found.code,
          expiresAt,
        }
      : undefined;
  }

  running(): boolean {
    return Boolean(this.child);
  }

  input(code: string): void {
    const text = code.trim();
    if (!this.child?.stdin || this.exit !== undefined)
      throw new Error("No sign-in is waiting for a code.");
    if (!text || text.length > 4096 || /\s/.test(text))
      throw new Error("Paste the whole code the page shows, without spaces.");
    this.inputAt = this.output.length;
    this.child.stdin.write(`${text}\n`);
  }

  poll(): Step {
    if (!this.child) return { status: "expired" };
    if (this.exit === undefined) {
      // Claude Code turns a malformed code away and waits for another; end
      // it with its words so the person starts again with a fresh page.
      const reply = this.inputAt >= 0 ? this.output.slice(this.inputAt) : "";
      if (!/invalid code/i.test(reply))
        return this.shown ?? { status: "pending" };
      const error = failure(reply, this.runtime);
      this.cancel();
      return this.end({ status: "failed", error });
    }
    // The page itself says when its code expires; only what came after it
    // tells why the sign-in ended.
    const after = this.output.slice(this.shownAt);
    const exit = this.exit;
    try {
      if (this.runtime === "antigravity" && exit === 0)
        bindAntigravityProfile(this.profileId);
    } finally {
      this.finish();
    }
    clearNativeLoginHealth();
    if (exit === 0) return this.end({ status: "complete" });
    const error = failure(after, this.runtime);
    return this.end(
      /denied|access_denied/i.test(after)
        ? { status: "denied", error }
        : /\bexpired\b|timed out/i.test(after)
          ? { status: "expired", error }
          : { status: "failed", error },
    );
  }

  private end(step: Step): Step {
    this.ended = {
      operationId: this.operationId,
      step,
      until: Date.now() + endedKeptMs,
    };
    return step;
  }

  /** How the sign-in with this id ended, if that was a moment ago. */
  endedAs(operationId: string): Step | undefined {
    const ended = this.ended;
    return ended?.operationId === operationId && Date.now() < ended.until
      ? ended.step
      : undefined;
  }

  cancel(): void {
    this.generation += 1;
    if (this.child && this.exit === undefined) {
      const pid = this.child.pid;
      try {
        if (process.platform === "win32") stopAgentProcess(this.child);
        else if (pid) process.kill(-pid, "SIGTERM");
        else this.child.kill("SIGTERM");
      } catch {
        this.child.kill("SIGTERM");
      }
    }
    this.finish();
  }

  private finish(): void {
    clearTimeout(this.expiry);
    this.shown = undefined;
    if (this.child) recordSignInPid(this.runtime, undefined);
    this.child = undefined;
    this.releaseLogin?.();
    this.releaseLogin = undefined;
  }
}

/** How long a finished sign-in's last answer can be asked again. */
const endedKeptMs = 2 * 60_000;

const signIns: Record<Runtime, NativeSignIn> = {
  antigravity: new NativeSignIn("antigravity"),
  claude: new NativeSignIn("claude"),
  codex: new NativeSignIn("codex"),
};

/** Runs the CLI's own logout; the login it removes is the worker's. */
function signOut(runtime: OriginalRuntime): Promise<void> {
  return new Promise((resolve, reject) => {
    const invocation = nativeCliInvocation(
      command(runtime),
      signOutArgs[runtime],
      environment(runtime),
    );
    const child = spawn(invocation.command, invocation.args, {
      env: invocation.env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const take = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16 * 1024);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const timer = setTimeout(() => child.kill("SIGTERM"), 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      clearNativeLoginHealth();
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${runtimeName[runtime]} could not sign out: ${failure(output, runtime)}`,
          ),
        );
    });
  });
}

/** What may cross to the server: an https page, bounded fields. */
function checkedStep(step: Step, operationId: string): NativeSignInStep {
  const clean: NativeSignInStep = { status: step.status, operationId };
  if (step.verificationUrl) {
    const url = new URL(step.verificationUrl);
    if (url.protocol !== "https:")
      throw new Error("the sign-in page is not an https address");
    clean.verificationUrl = url.toString();
  }
  if (step.userCode) clean.userCode = step.userCode.slice(0, 64);
  if (step.codeEntry) clean.codeEntry = true;
  if (step.expiresAt) clean.expiresAt = step.expiresAt;
  if (step.error) clean.error = step.error.slice(0, 300);
  return clean;
}

const operationIdPattern = /^[A-Za-z0-9_-]{16,100}$/;

/**
 * One step of a runtime's sign-in on this device. One sign-in per runtime:
 * a begin replaces a running one, and a step naming another sign-in is told
 * it expired.
 */
export async function nativeSignIn(
  request: NativeSignInRequestPayload,
): Promise<NativeSignInStep | undefined> {
  const runtime = request?.runtime;
  if (runtime !== "claude" && runtime !== "codex" && runtime !== "antigravity")
    throw new Error("Unknown runtime.");
  const signIn = signIns[runtime];
  const profileId = request.profileId ?? "antigravity_local";
  if (request.action === "sign_out") {
    signIn.cancel();
    if (runtime === "antigravity") {
      const release = await tryMaintainRuntime(runtime);
      if (!release)
        throw new Error(
          "Finish the current Antigravity session before signing out.",
        );
      try {
        requireAntigravityLogin(profileId);
        const invocation = await antigravityInvocationWithProxy(profileId);
        const client = new AcpClient(invocation, invocation.env.HOME!);
        try {
          const initial = await client.initialize();
          if (!initial.agentCapabilities?.auth?.logout)
            throw new Error("This Antigravity CLI does not support logout.");
          await client.request("logout", {});
          bindAntigravityProfile();
          clearNativeLoginHealth();
        } finally {
          client.close();
        }
      } finally {
        release();
      }
    } else await signOut(runtime);
    return undefined;
  }
  const operationId = request.operationId ?? "";
  if (!operationIdPattern.test(operationId))
    throw new Error("A sign-in operation id is required.");
  if (request.action === "begin")
    return checkedStep(await signIn.begin(operationId, profileId), operationId);
  if (
    runtime === "antigravity" &&
    request.profileId &&
    signIn.profileId !== profileId
  )
    return { status: "expired", operationId };
  if (operationId !== signIn.operationId || !signIn.running()) {
    // Its end was answered once already and the answer may have been lost.
    const ended =
      request.action === "poll" ? signIn.endedAs(operationId) : undefined;
    return ended
      ? checkedStep(ended, operationId)
      : { status: "expired", operationId };
  }
  switch (request.action) {
    case "poll":
      return checkedStep(signIn.poll(), operationId);
    case "input":
      signIn.input(String(request.input ?? ""));
      return checkedStep(signIn.poll(), operationId);
    case "dismiss":
      signIn.cancel();
      return { status: "expired", operationId };
    default:
      throw new Error(`Unknown sign-in action ${String(request.action)}.`);
  }
}
