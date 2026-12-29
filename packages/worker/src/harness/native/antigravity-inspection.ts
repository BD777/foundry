import { NativeAccountChangedError } from "./native-account-changed.js";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentModelOption,
  NativeAccountInspection,
  NativeAccountUsage,
  OfficialSkill,
  ProviderHealth,
} from "@bd777/foundry-protocol";
import { acquireRuntime } from "../agent-runtime/maintenance.js";
import { redactSecrets } from "../../platform/secret-redaction.js";
import { AcpClient } from "../agent-runtime/acp-client.js";
import {
  antigravityBoundProfile,
  antigravityLoginBinding,
  antigravityHome,
  antigravityInvocationWithProxy,
  requireAntigravityLogin,
} from "./antigravity.js";
import { clearNativeCliCache, nativeCli } from "./native-cli.js";
import { nativeCliInvocation } from "./native-invocation.js";
import { antigravityKeyringMessage } from "./antigravity-keyring.js";
import { readAntigravityIdentity } from "./antigravity-identity.js";
import { antigravityQuotaWindows } from "./native-quota.js";
import { createSelectedAccountInspector } from "./native-quota-cache.js";

type Model = { modelId: string; name?: string };
type Choice = { value?: string; name?: string; options?: Choice[] };
type Session = {
  sessionId: string;
  configOptions?: Array<{
    category?: string;
    id: string;
    currentValue?: string;
    options?: Choice[];
  }>;
  models?: { currentModelId?: string; availableModels?: Model[] };
};
function extractAntigravityEfforts(configOptions: Session["configOptions"]): {
  efforts: string[];
  defaultEffort?: string;
} {
  const effortChoice = configOptions?.find(
    (o) => o.category === "thought_level" || o.id === "thought_level",
  );
  const efforts =
    effortChoice?.options
      ?.flatMap((o) => o.options ?? [o])
      .flatMap((o) => (o.value ? [o.value] : [])) ?? [];
  const defaultEffort =
    typeof effortChoice?.currentValue === "string" &&
    effortChoice.currentValue &&
    efforts.includes(effortChoice.currentValue)
      ? effortChoice.currentValue
      : undefined;
  return { efforts, defaultEffort };
}

export async function readAntigravityCatalog(
  profileId: string,
): Promise<AgentModelOption[]> {
  const directory = mkdtempSync(join(tmpdir(), "foundry-agy-catalog-"));
  let release: (() => void) | undefined;
  let client: AcpClient | undefined;
  try {
    release = await acquireRuntime("antigravity", AbortSignal.timeout(30_000));
    requireAntigravityLogin(profileId);
    client = new AcpClient(
      await antigravityInvocationWithProxy(profileId),
      directory,
    );
    const timer = setTimeout(() => client?.close(), 30000);
    try {
      await client.initialize();
      const session = (await client.request("session/new", {
        cwd: directory,
        mcpServers: [],
      })) as Session;
      const modelChoice = session.configOptions?.find(
        (o) => o.category === "model" || o.id === "model",
      );
      const options = modelChoice?.options ?? [];
      const models = options
        .flatMap((o) => o.options ?? [o])
        .flatMap((o) =>
          typeof o.value === "string" ? [{ id: o.value, label: o.name }] : [],
        );
      const initialEfforts = extractAntigravityEfforts(session.configOptions);
      const current =
        modelChoice?.currentValue ?? session.models?.currentModelId;
      const catalog = models.length
        ? models
        : (session.models?.availableModels ?? []).map((m) => ({
            id: m.modelId,
            label: m.name,
          }));
      const enriched: AgentModelOption[] = [];
      for (const row of catalog) {
        let { efforts, defaultEffort } =
          row.id === current
            ? initialEfforts
            : { efforts: [] as string[], defaultEffort: undefined };
        if (row.id !== current && modelChoice) {
          try {
            const changed = (await client.request("session/set_config_option", {
              sessionId: session.sessionId,
              configId: modelChoice.id,
              value: row.id,
            })) as { configOptions?: Session["configOptions"] } | undefined;
            if (Array.isArray(changed?.configOptions)) {
              ({ efforts, defaultEffort } = extractAntigravityEfforts(
                changed.configOptions,
              ));
            }
          } catch {
            // Leave efforts empty when switching models in the idle catalog session is unsupported.
          }
        }
        enriched.push({
          ...row,
          ...(row.id === current ? { isDefault: true } : {}),
          ...(efforts.length ? { reasoningEfforts: efforts } : {}),
          ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
        });
      }
      return enriched;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await client?.close();
    release?.();
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Reads the official commands and skills Antigravity ships via an idle ACP
 * session (no model request). Returns undefined when no profile is signed in
 * so callers wait until login before caching.
 */
export async function readAntigravityOfficialSkills(
  profileId?: string,
): Promise<OfficialSkill[] | undefined> {
  const bound = profileId ?? antigravityBoundProfile();
  if (!bound) return undefined;
  const directory = mkdtempSync(join(tmpdir(), "foundry-agy-skills-"));
  let release: (() => void) | undefined;
  let client: AcpClient | undefined;
  try {
    release = await acquireRuntime("antigravity", AbortSignal.timeout(30_000));
    requireAntigravityLogin(bound);
    let resolveCommands: ((skills: OfficialSkill[]) => void) | undefined;
    const commandsReady = new Promise<OfficialSkill[]>((resolve) => {
      resolveCommands = resolve;
    });
    let received: OfficialSkill[] | undefined;
    client = new AcpClient(
      await antigravityInvocationWithProxy(bound),
      directory,
      {
        update({ update }) {
          if (
            update?.sessionUpdate === "available_commands_update" &&
            Array.isArray(update.availableCommands)
          ) {
            const mapped: OfficialSkill[] = update.availableCommands
              .filter(
                (cmd: {
                  name?: unknown;
                }): cmd is { name: string; description?: string } =>
                  typeof cmd?.name === "string" && cmd.name.trim().length > 0,
              )
              .map((cmd: { name: string; description?: string }) => ({
                name: cmd.name.trim(),
                ...(typeof cmd.description === "string" && cmd.description
                  ? { description: cmd.description }
                  : {}),
              }));
            received = mapped;
            resolveCommands?.(mapped);
          }
        },
      },
    );
    const timer = setTimeout(() => client?.close(), 30_000);
    try {
      await client.initialize();
      await client.request("session/new", { cwd: directory, mcpServers: [] });
      if (received) return received;
      return await Promise.race([
        commandsReady,
        new Promise<OfficialSkill[]>((resolve) => {
          const wait = setTimeout(() => resolve([]), 2000);
          wait.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    client?.close();
    release?.();
    rmSync(directory, { recursive: true, force: true });
  }
}

const statusCache = new Map<
  string,
  { until: number; health: ProviderHealth }
>();
const probing = new Set<string>();
let generation = 0;
let revision = 0;
export function antigravityHealthRevision(): number {
  return revision;
}

export function antigravityGeneration(profileId: string): string | undefined {
  const binary = nativeCli("antigravity").generation;
  if (!binary) return undefined;
  const binding = antigravityLoginBinding();
  return `${binary}:${profileId}:${binding?.profileId === profileId ? binding.generation : "signed-out"}`;
}
/**
 * Has the login read again. A working one stays usable meanwhile, as Claude's
 * and Codex's do: any chat's account check clears all three, and an agent
 * shown as unavailable takes no messages. A login that is gone is seen at
 * once (offlineHealth).
 */
export function clearAntigravityHealth(): void {
  generation++;
  revision++;
  for (const [profileId, entry] of statusCache)
    if (entry.health.status === "healthy") entry.until = 0;
    else statusCache.delete(profileId);
}

function offlineHealth(profileId: string): ProviderHealth | undefined {
  const cli = nativeCli("antigravity");
  const base = {
    provider: "antigravity",
    cli,
    secretStored: "local",
    authMode: "missing",
  } as const;
  if (!cli.installed)
    return {
      ...base,
      status: "unavailable",
      statusDetail: "Install the Antigravity CLI on this device.",
    };
  if (cli.keyring)
    return {
      ...base,
      status: "unavailable",
      statusDetail: antigravityKeyringMessage[cli.keyring],
    };
  if (antigravityBoundProfile() !== profileId)
    return {
      ...base,
      status: "missing_auth",
      statusDetail: "Sign in to this Antigravity profile.",
    };
  return undefined;
}

const base = {
  provider: "antigravity",
  secretStored: "local",
  authMode: "missing",
} as const;

/**
 * Why agy could not read the model catalog, in its own words: its last
 * "Error: …" line on stderr (an ineligible account, a refused permission, a
 * TLS or network error).
 */
export function antigravityCatalogProblem(
  output: string,
  timedOut: boolean,
): string {
  const error = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => /^\s*Error:\s*(.+)$/i.exec(line)?.[1]?.trim())
    .filter(Boolean)
    .at(-1);
  if (error) {
    const reason = redactSecrets(error);
    return `Antigravity: ${reason.length > 300 ? `${reason.slice(0, 299)}…` : reason}`;
  }
  return timedOut
    ? "Antigravity did not answer in time. Check this device's network."
    : "Antigravity could not read the model catalog. Check the CLI, network and OS keyring.";
}

async function checkAntigravityHealth(
  profileId: string,
): Promise<ProviderHealth> {
  const offline = offlineHealth(profileId);
  if (offline) return offline;
  const release = await acquireRuntime(
    "antigravity",
    AbortSignal.timeout(20_000),
  );
  try {
    requireAntigravityLogin(profileId);
    const { command, env } = await antigravityInvocationWithProxy(profileId);
    // models has no directory flags; HOME gives it the identical .gemini /
    // antigravity-cli layout used by the ACP login and runner.
    return await new Promise<ProviderHealth>((resolve) =>
      execFile(
        command,
        ["models"],
        {
          env,
          cwd: antigravityHome(profileId),
          timeout: 15000,
          maxBuffer: 512 * 1024,
        },
        (err, stdout, stderr) => {
          if (!err)
            resolve({
              ...base,
              status: "healthy",
              authMode: "local_config",
              statusDetail: "The Antigravity CLI could read the model catalog.",
            });
          else if (
            /please sign in|authentication required/i.test(stdout + stderr)
          )
            resolve({
              ...base,
              status: "missing_auth",
              statusDetail:
                "Antigravity requires a Google login on this device.",
            });
          else
            resolve({
              ...base,
              status: "unavailable",
              statusDetail: antigravityCatalogProblem(
                stderr,
                err.killed === true,
              ),
            });
        },
      ),
    );
  } finally {
    release();
  }
}

export function antigravityHealth(
  profileId = "antigravity_local",
): ProviderHealth {
  const offline = offlineHealth(profileId);
  if (offline) return offline;
  const cached = statusCache.get(profileId);
  if ((!cached || cached.until < Date.now()) && !probing.has(profileId)) {
    const started = generation;
    probing.add(profileId);
    void checkAntigravityHealth(profileId)
      .then((health) => {
        if (generation === started) {
          if (
            cached?.health.status !== health.status ||
            cached.health.statusDetail !== health.statusDetail
          )
            revision++;
          statusCache.set(profileId, { until: Date.now() + 60000, health });
        }
      })
      .catch(() => {})
      .finally(() => probing.delete(profileId));
  }
  return (
    cached?.health ?? {
      cli: nativeCli("antigravity"),
      ...base,
      status: "unavailable",
      statusDetail: "Checking the Antigravity login.",
    }
  );
}

async function readAntigravityQuota(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{
  usage: NativeAccountUsage[];
  quotaStatus: NativeAccountInspection["quotaStatus"];
  quotaReason?: NativeAccountInspection["quotaReason"];
}> {
  const resolved = nativeCliInvocation(command, ["usage", "--json"], env);
  return await new Promise((resolve) =>
    execFile(
      resolved.command,
      resolved.args,
      {
        env: resolved.env,
        cwd,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 512 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const combined = `${stdout}\n${stderr}`;
          if (
            /unknown (?:command|flag)|flag provided but not defined|usage of agy:/i.test(
              combined,
            )
          ) {
            resolve({
              usage: [],
              quotaStatus: "unsupported",
              quotaReason: "not_exposed",
            });
            return;
          }
          resolve({
            usage: [],
            quotaStatus: "unavailable",
            quotaReason: "native_read_failed",
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const usage = antigravityQuotaWindows(parsed);
          if (usage.length > 0) {
            resolve({ usage, quotaStatus: "supported" });
            return;
          }
        } catch {
          // Fall through to unavailable.
        }
        resolve({
          usage: [],
          quotaStatus: "unavailable",
          quotaReason: "native_read_failed",
        });
      },
    ),
  );
}

export async function inspectAntigravity(
  profileId = "antigravity_local",
  expectedGeneration?: string,
  includeIdentity = true,
): Promise<NativeAccountInspection> {
  clearNativeCliCache();
  const runtimeGeneration = antigravityGeneration(profileId);
  if (expectedGeneration && expectedGeneration !== runtimeGeneration)
    throw new NativeAccountChangedError(
      "The Antigravity login changed. Reload this profile.",
    );
  const health = await checkAntigravityHealth(profileId);
  const home = antigravityHome(profileId);
  let identity: Awaited<ReturnType<typeof readAntigravityIdentity>> = {};
  let quota: Awaited<ReturnType<typeof readAntigravityQuota>> = {
    usage: [],
    quotaStatus: "unavailable",
    ...(health.status === "missing_auth"
      ? {}
      : { quotaReason: "native_read_failed" }),
  };
  if (health.status === "healthy") {
    const release = await acquireRuntime(
      "antigravity",
      AbortSignal.timeout(15000),
    );
    try {
      requireAntigravityLogin(profileId);
      const { command, env } = await antigravityInvocationWithProxy(profileId);
      [identity, quota] = await Promise.all([
        includeIdentity ? readAntigravityIdentity(command, env) : {},
        readAntigravityQuota(command, env, home),
      ]);
    } finally {
      release();
    }
  }
  if (antigravityGeneration(profileId) !== runtimeGeneration)
    throw new NativeAccountChangedError(
      "The Antigravity login changed during account inspection.",
    );
  statusCache.set(profileId, { until: Date.now() + 60000, health });
  return {
    ...identity,
    runtime: "antigravity",
    runtimeGeneration,
    source: home,
    sources: [home],
    executionSource: home,
    checkedAt: new Date().toISOString(),
    status:
      health.status === "healthy"
        ? "verified"
        : health.status === "missing_auth"
          ? "not_signed_in"
          : "unavailable",
    authMode: health.status === "healthy" ? "subscription" : "unknown",
    message: health.statusDetail ?? "",
    usage: quota.usage,
    quotaStatus: quota.quotaStatus,
    ...(quota.quotaReason ? { quotaReason: quota.quotaReason } : {}),
  };
}

export const inspectSelectedAntigravityAccount =
  createSelectedAccountInspector<"antigravity">(
    (_runtime, profileId) =>
      antigravityGeneration(profileId ?? "antigravity_local"),
    (_runtime, profileId) =>
      inspectAntigravity(profileId ?? "antigravity_local"),
  );
