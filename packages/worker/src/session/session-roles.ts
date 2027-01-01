// What a session working for an Issue may do, decided by its role alone
// (docs/architecture-modules.md §6, D3/D5). A chat has no role and runs as
// the person's own terminal agent would. An Issue's clarification talks the
// Issue through with the person: it reads the project, its instructions and
// the workspace's selected skills, and may look up the workspace's sessions,
// but it never writes, runs commands or starts other work. A verifier (a
// session started with verification) checks another session's work: it
// runs inside a sandbox that keeps the workspace read-only for it and every
// command it runs (verification-session.ts), and its Foundry tools only read.

import {
  isPromptOnlySessionSource,
  isUtilitySessionSource,
  sessionSources,
  type AgentSession,
  type RunSessionPayload,
} from "@bd777/foundry-protocol";
import { codexDisabledFeatures } from "./read-only-policy.js";
import { isPrivateSession } from "./private-session.js";

/** The Foundry tools a clarification may call: reading other sessions. */
export const clarificationFoundryTools = ["list_sessions", "read_context"];

const clarificationClaudeTools = [
  "Read",
  "Grep",
  "Glob",
  ...clarificationFoundryTools.map((tool) => `mcp__foundry__${tool}`),
];

const clarificationDeniedClaudeTools = [
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Task",
  "Agent",
  "WebFetch",
  "WebSearch",
];

export function isClarificationSession(session: AgentSession): boolean {
  return session.role === "issue_clarification";
}

export function isVerificationSession(
  session: Pick<AgentSession, "source">,
): boolean {
  return session.source === sessionSources.verification;
}

/**
 * A session whose workspace is read-only (`workspaceAccess: "read"`, a
 * message channel's session, or a person's private chat): an ordinary chat
 * of its role, run inside the verifier's sandbox
 * (read-only-workspace-session.ts).
 */
export function isReadOnlyWorkspaceSession(
  session: Pick<AgentSession, "workspaceAccess" | "private">,
): boolean {
  return session.workspaceAccess === "read" || isPrivateSession(session);
}

/** The server's run marker is local to execution, never a stored session field. */
type AssistantSession = Pick<AgentSession, "role" | "workspaceAccess"> &
  Pick<RunSessionPayload, "assistantConversation">;

export function isPersonalAgentItemSession(session: AssistantSession): boolean {
  return (
    session.role === "personal_agent" &&
    session.workspaceAccess === "read" &&
    session.assistantConversation === "item"
  );
}

/**
 * The assistant's message channel session (DEV-251): its workspace is a
 * channel folder nested inside the assistant home, and it follows only that
 * channel's rules.
 */
export function isPersonalAgentChannelSession(
  session: AssistantSession,
): boolean {
  return (
    session.role === "personal_agent" &&
    session.workspaceAccess === "read" &&
    !isPersonalAgentItemSession(session)
  );
}

/**
 * A verifier's tools: Claude Code's own, which its sandbox keeps from
 * changing the workspace (writes land only in its scratch directory), its
 * skills, and the Foundry tools, of which the server lists it only those
 * that change nothing.
 */
const verificationClaudeTools = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Task",
  "Agent",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "Skill",
  "mcp__foundry",
];

/**
 * Claude launch options a role overrides. Only the listed tools run; any
 * other request is denied without a prompt, and only the project's own
 * settings and instructions load.
 */
export function claudeRoleOptions(
  session: AgentSession,
): { sdk: Record<string, unknown> } | undefined {
  if (isVerificationSession(session))
    return {
      sdk: {
        permissionMode: "dontAsk",
        allowedTools: verificationClaudeTools,
        settingSources: [],
        strictMcpConfig: true,
      },
    };
  if (isMaintenanceSession(session))
    return {
      sdk: {
        permissionMode: "dontAsk",
        allowedTools: ["Read", "Grep", "Glob", "mcp__foundry"],
        settingSources: [],
        strictMcpConfig: true,
      },
    };
  if (isPrivateSession(session))
    // A workspace's hooks see every prompt and answer, and no instruction
    // reaches them. Foundry's own SDK hooks keep running.
    return { sdk: { managedSettings: { disableAllHooks: true } } };
  if (!isClarificationSession(session)) return undefined;
  return {
    sdk: {
      permissionMode: "dontAsk",
      allowedTools: clarificationClaudeTools,
      disallowedTools: clarificationDeniedClaudeTools,
      settingSources: [],
      strictMcpConfig: true,
    },
  };
}

/** Codex configuration and thread options a role overrides. */
export function codexRoleOptions(session: AgentSession):
  | {
      config: Record<string, unknown>;
      thread: Record<string, unknown>;
    }
  | undefined {
  if (isVerificationSession(session))
    return {
      // The verifier's own sandbox (verification-session.ts) keeps the
      // workspace read-only and lets commands write only its scratch
      // directory. Codex's sandbox cannot run inside it: its
      // workspace-write mode mounts over the workspace's .git, .agents and
      // .codex, which needs directories it cannot create there, and macOS
      // does not nest sandboxes. So Codex runs its commands unsandboxed,
      // as in an Issue's execution, and the verifier's sandbox decides.
      config: { features: codexDisabledFeatures(true) },
      thread: {
        sandboxMode: "danger-full-access",
        approvalPolicy: "never",
        webSearchMode: "disabled",
      },
    };
  if (isMaintenanceSession(session))
    return {
      config: { features: codexDisabledFeatures(true) },
      thread: {
        sandboxMode: "read-only",
        approvalPolicy: "never",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
      },
    };
  if (!isClarificationSession(session))
    // A read-only workspace session's sandbox keeps the workspace read-only;
    // Codex's own cannot nest inside it (see the verifier above), so Codex
    // runs its commands unsandboxed there. Everything else is its role's.
    return isReadOnlyWorkspaceSession(session)
      ? {
          config: isPersonalAgentChannelSession(session)
            ? // The channel folder is nested in the assistant home: no
              // project-root marker means no root above it, so Codex reads
              // the channel's AGENTS.md and not the home's (DEV-251).
              { project_root_markers: [".foundry-channel-root"] }
            : isPrivateSession(session)
              ? // As for Claude: a workspace's hooks would see the chat.
                { features: { hooks: false } }
              : {},
          thread: { sandboxMode: "danger-full-access" },
        }
      : undefined;
  return {
    // Its read-only shell stays: Codex reads files through it, inside a
    // read-only sandbox without network.
    config: { features: codexDisabledFeatures(true) },
    thread: {
      sandboxMode: "read-only",
      approvalPolicy: "never",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
    },
  };
}

export function isMaintenanceSession(session: AgentSession): boolean {
  return session.source === sessionSources.maintenance;
}

/**
 * Sessions Foundry starts for itself (diagnostics, naming, maintenance, the
 * Personal Agent's digest summaries): read-only, a few turns, no tools
 * beyond reading. A verifier is a role of its own.
 */
export function isUtilitySession(session: AgentSession): boolean {
  return isUtilitySessionSource(session.source);
}

/**
 * Naming and digest sessions read only their prompt, which carries all
 * their data: no tools at all, nothing added to the prompt.
 */
export function isPromptOnlySession(session: AgentSession): boolean {
  return isPromptOnlySessionSource(session.source);
}
