import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderHealth } from "@bd777/foundry-protocol";
import { loadClaudeSdk } from "../agent-runtime/claude-sdk.js";
import { claudeAccount } from "../native/native-account.js";
import {
  nativeCli,
  nativeCliWithUpdate,
  outdatedNote,
  resolveClaudeCommand,
} from "../native/native-cli.js";
import { windowsClaudeBash } from "../native/native-invocation.js";
import {
  claudeRenewalPending,
  clearNativeLoginHealth,
  nativeLoginHealth,
} from "../native/native-login.js";
import { nativeLoginEnvironment } from "../native/native-login-environment.js";
import {
  inspectNativeAccount,
  readClaudeCatalog,
} from "../native/native-inspection.js";
import { inspectSelectedAccount } from "../native/native-quota-cache.js";
import { prepareNativeOperation } from "../native/native-operation.js";
import type { HarnessRuntimeAdapter, InstalledOfficialSkill } from "./types.js";

const claudeHealthCacheMs = 60_000;
let claudeLocalHealthCache:
  { expiresAt: number; value: ProviderHealth } | undefined;

function detectClaudeLocalAuthHealth(): ProviderHealth {
  if (!nativeCli("claude").installed) {
    return {
      provider: "claude",
      status: "missing_auth",
      authMode: "missing",
      secretStored: "local",
      statusDetail: "Claude Code is not installed on this device.",
    };
  }
  return {
    provider: "claude",
    status: "healthy",
    accountLabel: claudeAccount()?.label,
    authMode: "local_config",
    secretStored: "local",
  };
}

function claudeLocalAuthHealth(): ProviderHealth {
  const now = Date.now();
  if (claudeLocalHealthCache && claudeLocalHealthCache.expiresAt > now) {
    return claudeLocalHealthCache.value;
  }
  const value = detectClaudeLocalAuthHealth();
  claudeLocalHealthCache = { expiresAt: now + claudeHealthCacheMs, value };
  return value;
}

function claudeHealth(): ProviderHealth {
  const cli = nativeCliWithUpdate("claude");
  const apiKey = process.env.ANTHROPIC_API_KEY;
  let health: ProviderHealth;
  if (!apiKey) {
    if (process.platform === "win32") health = nativeLoginHealth("claude");
    else {
      const localHealth = claudeLocalAuthHealth();
      health = !cli.installed
        ? {
            provider: "claude",
            status: "unavailable",
            authMode: localHealth.authMode,
            secretStored: "local",
            statusDetail:
              localHealth.statusDetail ??
              "Claude Code is not installed on this device.",
          }
        : localHealth;
    }
  } else if (!cli.installed) {
    health = {
      provider: "claude",
      status: "unavailable",
      authMode: "env",
      secretStored: "local",
      statusDetail: "Claude Code is not installed on this device.",
    };
  } else {
    health = {
      provider: "claude",
      status: "healthy",
      authMode: "env",
      secretStored: "local",
      statusDetail: "Environment key is configured.",
    };
  }
  const outdated = outdatedNote("claude", cli);
  const note = [
    outdated && !health.statusDetail?.includes(outdated) ? outdated : undefined,
    process.platform === "win32" && cli.installed
      ? windowsClaudeBash().note
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ...health,
    cli,
    ...(note
      ? {
          statusDetail: health.statusDetail
            ? `${health.statusDetail} ${note}`
            : note,
        }
      : {}),
  };
}

async function claudeSessionCommands(
  cwd: string,
  bundled: boolean,
): Promise<Array<{ name: string; description?: string }>> {
  const sdk = (await loadClaudeSdk()) as {
    query: (input: {
      prompt: AsyncIterable<never>;
      options: Record<string, unknown>;
    }) => {
      close: () => void;
      dispose: () => Promise<void>;
      initializationResult: () => Promise<{
        commands: Array<{ name: string; description?: string }>;
      }>;
    };
  };
  const abortController = new AbortController();
  const silent = (async function* (): AsyncGenerator<never> {
    await new Promise<void>((done) => {
      if (abortController.signal.aborted) done();
      else
        abortController.signal.addEventListener("abort", () => done(), {
          once: true,
        });
    });
  })();
  const operation = prepareNativeOperation(
    { runtime: "claude", id: "official-skills", connectionType: "local_login" },
    { ...process.env, ...nativeLoginEnvironment("claude") },
    cwd,
  );
  let session: ReturnType<typeof sdk.query> | undefined;
  try {
    session = sdk.query({
      prompt: silent,
      options: {
        abortController,
        cwd,
        env: {
          ...operation.env,
          HOME: cwd,
          ...(bundled ? {} : { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1" }),
        },
        pathToClaudeCodeExecutable: resolveClaudeCommand(),
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        tools: [],
        persistSession: false,
      },
    });
    return (await session.initializationResult()).commands;
  } finally {
    abortController.abort();
    try {
      await session?.dispose();
    } finally {
      operation.dispose();
    }
  }
}

async function readClaudeOfficialSkills(): Promise<InstalledOfficialSkill[]> {
  if (claudeRenewalPending())
    throw new Error(
      "Claude Code's login is due for renewal; its skills are read on a later check.",
    );
  const cwd = mkdtempSync(join(tmpdir(), "foundry-official-skills-"));
  try {
    const [withBundled, without] = await Promise.all([
      claudeSessionCommands(cwd, true),
      claudeSessionCommands(cwd, false),
    ]);
    const plain = new Set(without.map((command) => command.name));
    return withBundled
      .filter((command) => !plain.has(command.name))
      .map((command) => ({
        name: command.name,
        description: command.description,
      }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export const claudeHarnessRuntime: HarnessRuntimeAdapter = {
  id: "claude",
  displayName: "Claude Code",
  cli: () => nativeCliWithUpdate("claude"),
  health: claudeHealth,
  clearCachedHealth: clearNativeLoginHealth,
  inspectAccount: (options) =>
    options?.runtimeGeneration
      ? inspectSelectedAccount(
          "claude",
          options.runtimeGeneration,
          options.refresh,
        )
      : inspectNativeAccount("claude", options?.source),
  readOfficialSkills: readClaudeOfficialSkills,
  listNativeModels: () => readClaudeCatalog(),
};
