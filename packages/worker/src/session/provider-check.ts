import { readAntigravityCatalog } from "../harness/native/antigravity-inspection.js";
import { selectedExternalConnection } from "../harness/external-connection.js";
import {
  registeredExternalConnection,
  withExternalCheck,
} from "../harness/external-connection-registry.js";
import { loadClaudeSdk } from "../harness/agent-runtime/claude-sdk.js";
/**
 * Whether a provider found in the device's agent configuration really works.
 * Seeing an endpoint in a config file says nothing about it answering, so
 * each one is checked by a one-turn conversation through the agent's own SDK,
 * the way a chat would run it; never by calling the provider's API directly.
 * A result stands until the provider's configuration or the device's login
 * changes; a failure is retried after an hour.
 */
import { CodexAppServerThread } from "./runner/codex-app-server.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProfileDefinition,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import { writeJSON } from "../platform/storage.js";
import {
  resolveClaudeCommand,
  resolveCodexCommand,
} from "../harness/native/native-cli.js";
import {
  profileConfigFromDefinition,
  profileID,
  profileRuntimeEnvironment,
  withDispatchCredential,
  type AgentProfileLocalConfig,
} from "../harness/profiles.js";
import {
  needsProviderCheck,
  providerCheckDue,
  providerCheckFingerprint,
  providerChecksPath,
  readProviderChecks,
  type ProviderCheck,
} from "../harness/provider-check-state.js";
import { externalConnectionAsGiven } from "../harness/external-profile-defaults.js";
import {
  codexProfileConfig,
  codexSessionEnvironment,
} from "./runner/codex-options.js";
import { resolveProviderProxyEnv } from "../platform/provider-proxy.js";
import { sessionEnvironment } from "./session-ambient.js";
import { acquireClaudeSettings } from "./session-launch-options.js";
import { errorMessage } from "../platform/utils.js";
import { redactTranscriptText } from "../platform/secret-redaction.js";

const checkTimeoutMs = 120_000;
const prompt = "Reply with the single word OK.";

function checkErrorMessage(error: unknown): string {
  const text = redactTranscriptText(errorMessage(error));
  return text.trim().slice(0, 500) || "The agent did not answer.";
}

/**
 * A provider that answers "limit reached" works; its quota is used up for
 * now. Claude Code says "You've hit your weekly limit · resets 2pm (…)" or
 * "usage limit reached"; endpoints say rate limit, 429 or quota.
 */
const quotaPatterns = [
  /\bhit your\b[^.]*\blimit\b/i,
  /\busage limit\b/i,
  /\brate[ _-]?limit/i,
  /\btoo many requests\b/i,
  /\b(status|http|error|code)\D{0,10}429\b/i,
  /\b(insufficient|exceeded)[ _a-z]*quota\b/i,
];

export function checkFailureReason(
  message: string,
): ProviderCheck["reason"] | undefined {
  return quotaPatterns.some((pattern) => pattern.test(message))
    ? "quota_exhausted"
    : undefined;
}

async function runCodexTurn(
  profile: AgentProfileLocalConfig,
  directory: string,
  signal: AbortSignal,
): Promise<void> {
  const env = {
    ...codexSessionEnvironment(directory, profile),
    ...(await resolveProviderProxyEnv(profileID(profile))),
  };
  const thread = new CodexAppServerThread(
    resolveCodexCommand(),
    env,
    codexProfileConfig(profile, env),
    {
      workingDirectory: directory,
      sandboxMode: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      model: profile.model?.trim() || undefined,
    },
  );
  // Codex retries a failing provider quietly; its last reported error is
  // what tells the user why the provider does not answer.
  let lastError = "";
  try {
    const { events } = await thread.runStreamed(prompt, { signal });
    for await (const value of events) {
      const event = value as CodexEvent;
      const message =
        event.type === "error"
          ? event.message
          : event.type === "turn.failed"
            ? event.error?.message
            : event.item?.type === "error"
              ? event.item.message
              : undefined;
      if (message) lastError = message;
      if (event.type === "turn.failed")
        throw new Error(lastError || "The turn failed.");
    }
  } catch (error) {
    if (lastError && signal.aborted)
      throw new Error(`No answer within two minutes. Last error: ${lastError}`);
    throw error;
  }
}

interface CodexEvent {
  type: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; message?: string };
}

async function runClaudeTurn(
  profile: AgentProfileLocalConfig,
  directory: string,
  signal: AbortSignal,
): Promise<void> {
  const packageName = "@anthropic-ai/claude-agent-sdk";
  const sdk = (await loadClaudeSdk()) as {
    query: (input: {
      prompt: string;
      options: Record<string, unknown>;
    }) => AsyncIterable<{ type?: string; subtype?: string; result?: string }>;
  };
  const abortController = new AbortController();
  signal.addEventListener("abort", () => abortController.abort(), {
    once: true,
  });
  const model = profile.model?.trim();
  const settings = acquireClaudeSettings(
    `provider-check:${profileID(profile)}`,
    { env: profileRuntimeEnvironment(profile) },
  );
  try {
    for await (const message of sdk.query({
      prompt,
      options: {
        abortController,
        cwd: directory,
        env: {
          ...sessionEnvironment(directory, profile),
          ...(await resolveProviderProxyEnv(profileID(profile))),
        },
        maxTurns: 1,
        pathToClaudeCodeExecutable: resolveClaudeCommand(),
        connectionAdapter: selectedExternalConnection(profile),
        permissionMode: "default",
        settings: settings.path,
        tools: [],
        ...(model ? { model } : {}),
      },
    })) {
      if (message.type === "result" && message.subtype !== "success")
        throw new Error(
          message.result || `Claude ended with ${message.subtype}.`,
        );
    }
  } finally {
    settings.release();
  }
}

/** Runs one check now, without recording it. */
async function runProviderCheck(
  profile: AgentProfileLocalConfig,
  health: ProviderHealth[],
): Promise<ProviderCheck> {
  const directory = mkdtempSync(join(tmpdir(), "foundry-provider-check-"));
  const timeout = AbortSignal.timeout(checkTimeoutMs);
  try {
    if (profile.runtime === "antigravity")
      await readAntigravityCatalog(profileID(profile));
    else if (profile.runtime === "codex")
      await runCodexTurn(profile, directory, timeout);
    else await runClaudeTurn(profile, directory, timeout);
    return {
      status: "passed",
      checkedAt: new Date().toISOString(),
      fingerprint: providerCheckFingerprint(profile, health),
    };
  } catch (error) {
    const message =
      timeout.aborted && !String(error).includes("Last error")
        ? "The agent did not answer within two minutes."
        : checkErrorMessage(error);
    const reason = checkFailureReason(message);
    return {
      status: "failed",
      checkedAt: new Date().toISOString(),
      message,
      ...(reason ? { reason } : {}),
      fingerprint: providerCheckFingerprint(profile, health),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Runs one check now and records it. */
export async function checkProvider(
  profile: AgentProfileLocalConfig,
  health: ProviderHealth[],
): Promise<ProviderCheck> {
  const check = await runProviderCheck(profile, health);
  writeJSON(providerChecksPath(), {
    ...readProviderChecks(),
    [profileID(profile)]: check,
  });
  return check;
}

/**
 * The explicit check of a server profile the server hands this device, with
 * its key, exactly as a session would run it. The server records the
 * result; this device keeps neither the result nor the key.
 */
export async function checkServerProfile(
  definition: ProfileDefinition,
  credential: string | undefined,
): Promise<ProviderCheck> {
  return runProviderCheck(
    withDispatchCredential(profileConfigFromDefinition(definition), credential),
    [],
  );
}

/**
 * The explicit check of one registered external connection, as
 * `foundry-worker connection check` and the Devices page run it. One at a
 * time per connection: a second request while one runs is refused.
 */
export async function checkExternalConnection(
  id: string,
): Promise<ProviderCheck & { profileId: string }> {
  const profile = registeredExternalConnection(id);
  // The connection is checked as its connector gave it; the person's
  // default model is one it lists and does not make a different connection.
  return withExternalCheck(id, profile.label ?? id, async () => ({
    profileId: id,
    ...(await checkProvider(externalConnectionAsGiven(profile), [])),
  }));
}

let running: Promise<void> | undefined;

/**
 * Checks every discovered provider whose result is missing, stale or a
 * failure due for retry. They run side by side, so one provider that never
 * answers does not hold back the others, and each result is handed to
 * `onChecked` as it lands for the caller to re-report the device's profiles.
 */
export function checkDueProviders(
  profiles: AgentProfileLocalConfig[],
  health: ProviderHealth[],
  onChecked: () => void,
): Promise<void> {
  running ??= (async () => {
    try {
      const checks = readProviderChecks();
      await Promise.all(
        profiles
          .filter((profile) => profile.connectionType !== "external")
          .filter(needsProviderCheck)
          .filter((profile) =>
            providerCheckDue(profileID(profile), profile, health, checks),
          )
          .map((profile) => checkProvider(profile, health).then(onChecked)),
      );
    } finally {
      running = undefined;
    }
  })();
  return running;
}
