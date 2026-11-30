import { withNativeSourceOverrides } from "../harness/native/native-runtime-paths.js";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { foundryStatePath } from "../platform/state-root.js";
import { isolatedClaudeEnvironment } from "../harness/runtime-isolation.js";
import { withManagedTools } from "../skills/managed-tools.js";
import { loginShellPath } from "./login-path.js";
import { windowsEnv } from "../platform/windows.js";
import { joinPaths, servicePath } from "../platform/path-list.js";
import { sessionToolsFolder } from "../skills/session-tools.js";
import type { AgentSession } from "@bd777/foundry-protocol";
import {
  sessionBrowserEnvironment,
  sessionBrowserToolEnvironment,
  sessionScratchEnvironment,
} from "../resources/resource-pool.js";
import {
  isReadOnlyWorkspaceSession,
  isUtilitySession,
  isVerificationSession,
} from "./session-roles.js";
import {
  baseProcessEnvironment,
  profileID,
  profileRuntimeEnvironment,
  type AgentProfileLocalConfig,
} from "../harness/profiles.js";
import { currentInput } from "./session-prompt.js";
import { registerKnownSecret } from "../platform/secret-redaction.js";
import { withSessionConnectors } from "../connectors/index.js";

/**
 * Per-session ambient environment (CHAT-01).
 *
 * Each dispatch of a session carries a freshly minted FOUNDRY_SESSION_TOKEN
 * plus the server URL. They authorize the session's Foundry tools, the
 * server's HTTP MCP (foundryToolsEndpoint). The commands an agent runs never
 * see the token: Claude gets it over its input stream (a header of the MCP
 * server it is handed after start, see withoutSessionToken), Codex reads the
 * variable itself and keeps it out of its shell (codexSessionSecretsConfig).
 * Only a custom profile command, which is not an agent Foundry can configure,
 * receives it as environment. The values are process-scoped and never
 * written to disk. Registered for the lifetime of one executeAgentSession
 * run, keyed by Foundry session id.
 */

export interface SessionAmbientEnv {
  serverURL: string;
  sessionToken: string;
  workspaceID: string;
  /** Where relative connector secretFiles paths resolve. */
  workspacePath?: string;
  /** False for Issue, verifier and utility work that may not read connector secrets. */
  connectorInstanceFiles?: boolean;
}

const ambientBySession = new Map<string, SessionAmbientEnv>();

/** Stable transcript locator only: does not prepare or invoke the external adapter. */
export function externalConnectionDataHome(
  profile: AgentProfileLocalConfig,
): string {
  const identity = createHash("sha256")
    .update(JSON.stringify([profile.id, profile.externalConnection?.identity]))
    .digest("hex");
  return foundryStatePath("connection-data", identity, "claude");
}

/** Retain discovery even if an external connection was removed or changed identity. */
export function externalConnectionDataHomes(): string[] {
  let entries;
  try {
    entries = readdirSync(foundryStatePath("connection-data"), {
      withFileTypes: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
    .map((entry) => foundryStatePath("connection-data", entry.name, "claude"));
}

export function registerSessionAmbientEnv(
  sessionID: string,
  ambient: SessionAmbientEnv,
): () => void {
  ambientBySession.set(sessionID, ambient);
  // Stays known after the run: a later transcript may still show it.
  registerKnownSecret(ambient.sessionToken);
  return () => {
    if (ambientBySession.get(sessionID) === ambient) {
      ambientBySession.delete(sessionID);
    }
  };
}

/** The active session holding this MCP bearer token, without exposing the token. */
export function sessionAmbientForToken(
  token: string,
): SessionAmbientEnv | undefined {
  const value = token.trim();
  if (!value) return undefined;
  for (const ambient of ambientBySession.values()) {
    if (ambient.sessionToken === value) return ambient;
  }
  return undefined;
}

/** The variable a session process reads its Foundry bearer token from. */
export const foundryTokenEnvName = "FOUNDRY_SESSION_TOKEN";

/**
 * Environment variables every spawned session process must receive, across
 * Claude SDK, Codex CLI and custom-command execution paths. Returns an empty
 * object for an unknown session (e.g. synthetic test invocations).
 */
export function sessionAmbientEnvironment(
  sessionID: string | undefined,
): NodeJS.ProcessEnv {
  if (!sessionID) return {};
  const ambient = ambientBySession.get(sessionID);
  if (!ambient) return {};
  return {
    FOUNDRY_SERVER_URL: ambient.serverURL,
    [foundryTokenEnvName]: ambient.sessionToken,
    FOUNDRY_WORKSPACE_ID: ambient.workspaceID,
  };
}

/**
 * A session environment without the Foundry token, for an agent that gets
 * it another way: every process the agent starts inherits this environment,
 * and a prompt-injected command could send the token anywhere.
 */
export function withoutSessionToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [foundryTokenEnvName]: _token, ...rest } = env;
  return rest;
}

/**
 * Whether a session gets its own scratch directory (TMPDIR) and browser
 * leases from the Resource Pool: sessions the daemon dispatched. Issue
 * sessions, verifiers and read-only workspace sessions run in a sandbox with
 * their own temporary space.
 */
export function usesSessionScratch(session: AgentSession): boolean {
  return (
    Boolean(session.id) &&
    ambientBySession.has(session.id) &&
    !session.issueId &&
    !isUtilitySession(session) &&
    !isVerificationSession(session) &&
    !isReadOnlyWorkspaceSession(session)
  );
}

/**
 * The full environment of a session process: the profile's runtime
 * environment plus the session's identity, attachments and ambient
 * orchestration credentials.
 */
export function sessionEnvironment(
  workspacePath: string,
  profile: AgentProfileLocalConfig,
  session?: AgentSession,
  ownerId?: string,
): NodeJS.ProcessEnv {
  const base = withNativeSourceOverrides(
    baseProcessEnvironment(profile),
    profile.env,
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    // Tools Foundry installed for skills come first: the session's own
    // pinned folder when its run has one.
    // then the login shell's PATH (Codex runs commands without a login
    // shell, which would rebuild it), then the service's own.
    PATH: withManagedTools(
      servicePath(
        joinPaths(
          loginShellPath(),
          process.platform === "win32" ? windowsEnv(base, "PATH") : base.PATH,
        ),
      ),
      sessionToolsFolder(session?.id),
    ),
    ...profileRuntimeEnvironment(profile, session),
    ...sessionAmbientEnvironment(session?.id),
    FOUNDRY_ATTACHMENTS_JSON: JSON.stringify(
      session ? (currentInput(session).attachments ?? []) : [],
    ),
    FOUNDRY_AGENT_PROFILE: profileID(profile),
    FOUNDRY_AGENT_PROFILE_LABEL: profile.label ?? profileID(profile),
    FOUNDRY_WORKSPACE: workspacePath,
    FOUNDRY_SESSION_ID: session?.id ?? process.env.FOUNDRY_SESSION_ID ?? "",
    FOUNDRY_SESSION_SOURCE:
      session?.source ?? process.env.FOUNDRY_SESSION_SOURCE ?? "chat",
    ...(session && usesSessionScratch(session)
      ? {
          ...sessionScratchEnvironment(session.id),
          ...sessionBrowserEnvironment(session.id),
        }
      : {}),
  };
  // What the session's connectors add: their variables, git settings joined
  // to its own, and the folder of the tools linked for it first on PATH.
  if (process.platform === "win32")
    for (const name of Object.keys(env))
      if (name !== "PATH" && name.toUpperCase() === "PATH") delete env[name];
  Object.assign(env, withSessionConnectors(env, session?.id));
  if (
    profile.connectionType === "external" &&
    profile.preparedExternalConfigHome
  ) {
    Object.assign(env, profile.preparedExternalEnvironment);
    for (const value of Object.values(
      profile.preparedExternalEnvironment ?? {},
    ))
      registerKnownSecret(value);
  }
  if (session)
    Object.assign(
      env,
      sessionBrowserToolEnvironment(
        env,
        usesSessionScratch(session) ? session.id : undefined,
      ),
    );
  if (
    profile.connectionType === "external" &&
    !env.FOUNDRY_EXECUTION_SESSION_ROOT
  ) {
    // Distinct external identities never share native history or login stores.
    const directory = externalConnectionDataHome(profile);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: directory,
      FOUNDRY_NATIVE_CLAUDE_SOURCE_HOME: directory,
      FOUNDRY_NATIVE_CLAUDE_CONFIG_HOME: directory,
      FOUNDRY_NATIVE_CLAUDE_GLOBAL_HOME: directory,
      FOUNDRY_NATIVE_CLAUDE_DATA_HOME: directory,
      FOUNDRY_NATIVE_CLAUDE_CREDENTIAL_NAMESPACE: directory,
    });
  }
  return profile.runtime === "claude"
    ? isolatedClaudeEnvironment(profile, env, workspacePath, ownerId)
    : env;
}

/**
 * The Foundry tools (session orchestration over the server's MCP endpoint)
 * for a session that holds an orchestration identity. Utility sessions such
 * as naming never get them.
 */
export function foundryToolsEndpoint(
  session: AgentSession,
): { url: string; token: string } | undefined {
  if (isUtilitySession(session)) return undefined;
  const ambient = ambientBySession.get(session.id);
  if (!ambient?.sessionToken || !ambient.serverURL) return undefined;
  return {
    url: new URL("/api/mcp", ambient.serverURL).toString(),
    token: ambient.sessionToken,
  };
}
