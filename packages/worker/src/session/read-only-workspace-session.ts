// How a session with `workspaceAccess: "read"` runs (a message channel's
// session, DEV-203): an ordinary chat of its role, in its workspace, inside
// the verifier's sandbox (verification-session.ts), so the workspace is
// read-only for its agent and every command it runs. Its runtime's records
// and its temporary directory live in a private directory beside the
// workspace's other execution state.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentSession } from "@bd777/foundry-protocol";
import {
  ExecutionStore,
  identifier,
} from "../candidate-store/execution-storage.js";
import {
  adoptPrivateAttachments,
  isPrivateSession,
  privateAttachmentsDirectory,
  privateAttachmentsEnv,
  readOnlySessionsRoot,
} from "./private-session.js";
import { withSessionConnectors } from "../connectors/index.js";
import { antigravityHookFiles } from "../harness/native/antigravity.js";
import { privateChatEnv } from "../harness/private-chat-instructions.js";
import { sandboxReady } from "../sandbox/index.js";
import { withManagedTools } from "../skills/managed-tools.js";
import { sessionToolsFolder } from "../skills/session-tools.js";
import type { SessionAmbientEnv } from "./session-ambient.js";
import type { WorkspaceSandbox } from "./index.js";
import {
  readOnlyWorkspaceExecution,
  writableWorkspaceExecution,
} from "./verification-session.js";

/** Where a read-only workspace session keeps its private state. */
export function readOnlySessionDirectory(
  workspaceId: string,
  sessionId: string,
  store = new ExecutionStore(),
): string {
  return resolve(
    readOnlySessionsRoot(workspaceId, store),
    identifier(sessionId),
  );
}

/**
 * The home its processes have: the private scratch its sandbox lets it
 * write, kept across turns (verification-session.ts).
 */
export function readOnlySessionHome(
  workspaceId: string,
  sessionId: string,
  store = new ExecutionStore(),
): string {
  return resolve(
    readOnlySessionDirectory(workspaceId, sessionId, store),
    "scratch",
  );
}

/**
 * Where and how a read-only workspace session's turn runs. Without a ready
 * sandbox the turn fails: it never runs unsandboxed.
 */
export function readOnlySessionExecution(
  session: AgentSession,
  workspacePath: string,
  ambient: SessionAmbientEnv,
  store = new ExecutionStore(),
  ready = sandboxReady("readonly_agent"),
  platform = process.platform,
): { cwd: string; stateRoot: string; sandbox: WorkspaceSandbox } {
  if (isPrivateSession(session))
    return privateSessionExecution(
      session,
      workspacePath,
      ambient,
      store,
      ready,
      platform,
    );
  if (!ready)
    throw new Error(
      platform === "win32"
        ? "This read-only workspace session requires Foundry isolation, which is unavailable on Windows. Run it on an isolation-capable device."
        : "This session's workspace is read-only, and this device cannot sandbox it (on Linux it needs bubblewrap with user namespaces); the message was not run.",
    );
  return readOnlyWorkspaceExecution(
    readOnlySessionDirectory(session.workspaceId, session.id, store),
    workspacePath,
    ambient,
    "read-only-session.sb",
    (env) => withSessionTools(env, session.id),
    // It works on other people's messages: the person's own files (their
    // CLI logins, ~/.ssh, browser data) stay out of its reach. Its tools
    // and connectors come from Foundry's folders and its scratch home.
    "hidden",
  );
}

/**
 * The agent process runs apart from the worker, which holds the session's
 * connectors and pinned tools: hand them over as its environment.
 */
function withSessionTools(
  env: NodeJS.ProcessEnv,
  sessionId: string,
): NodeJS.ProcessEnv {
  const withConnectors = withSessionConnectors(env, sessionId);
  return {
    ...withConnectors,
    PATH: withManagedTools(withConnectors.PATH, sessionToolsFolder(sessionId)),
  };
}

/**
 * How a person's private chat runs: as a read-only workspace session, with
 * the person's own files readable (it is their own chat, as a verifier's
 * are), and everything it leaves (its runtime's home, records, temporary
 * files, credentials copies and attachments) inside its private directory,
 * which the person's Done removes (session-purge.ts). It never runs
 * unsandboxed, and not on Windows, where Foundry has no such sandbox.
 */
function privateSessionExecution(
  session: AgentSession,
  workspacePath: string,
  ambient: SessionAmbientEnv,
  store: ExecutionStore,
  ready: boolean,
  platform: NodeJS.Platform,
): { cwd: string; stateRoot: string; sandbox: WorkspaceSandbox } {
  if (platform === "win32" || !ready)
    throw new Error(
      platform === "win32"
        ? "Private chats need Foundry isolation, which is unavailable on Windows. Start it on a macOS or Linux device."
        : "Private chats need Foundry isolation, and this device cannot sandbox one (on Linux it needs bubblewrap with user namespaces); the message was not run.",
    );
  const attachments = privateAttachmentsDirectory(
    session.workspaceId,
    session.id,
    store,
  );
  const frames = resolve(attachments, "frames");
  const execution = readOnlyWorkspaceExecution(
    readOnlySessionDirectory(session.workspaceId, session.id, store),
    workspacePath,
    ambient,
    "private-session.sb",
    (env) => ({
      ...withSessionTools(env, session.id),
      [privateAttachmentsEnv]: attachments,
      [privateChatEnv]: "1",
    }),
    "readable",
  );
  mkdirSync(frames, { recursive: true, mode: 0o700 });
  const { profile } = execution.sandbox;
  return {
    ...execution,
    sandbox: {
      ...execution.sandbox,
      profile: {
        ...profile,
        // The files it was sent are its to read; its tools' frames are the
        // only ones it writes there.
        protectedReadRoots: [...profile.protectedReadRoots, attachments],
        writeRoots: [...profile.writeRoots, frames],
        // Claude and Codex are told to run no workspace hooks
        // (session-roles.ts); agy has no such switch.
        hiddenFiles:
          session.provider === "antigravity"
            ? antigravityHookFiles(workspacePath)
            : [],
      },
      adoptAttachments: (files) =>
        adoptPrivateAttachments(files, workspacePath, attachments),
    },
  };
}

/**
 * How a writable session in a message channel's lineage runs (DEV-265): its
 * workspace stays writable, but the person's own files stay hidden, so a
 * helper cannot read the credentials the channel's tool holds. Without a
 * ready sandbox the turn fails, as a read-only session does.
 */
export function channelLineageSessionExecution(
  session: AgentSession,
  workspacePath: string,
  ambient: SessionAmbientEnv,
  store = new ExecutionStore(),
  ready = sandboxReady("writable_tree"),
  platform = process.platform,
): { cwd: string; stateRoot: string; sandbox: WorkspaceSandbox } {
  if (!ready)
    throw new Error(
      platform === "win32"
        ? "This message channel session requires Foundry isolation, which is unavailable on Windows. Run it on an isolation-capable device."
        : "This session works for a message channel, and this device cannot sandbox its files (on Linux it needs bubblewrap with user namespaces); the message was not run.",
    );
  return writableWorkspaceExecution(
    readOnlySessionDirectory(session.workspaceId, session.id, store),
    workspacePath,
    ambient,
    "channel-lineage-session.sb",
    (env) => {
      const withConnectors = withSessionConnectors(env, session.id);
      return {
        ...withConnectors,
        PATH: withManagedTools(
          withConnectors.PATH,
          sessionToolsFolder(session.id),
        ),
      };
    },
    "hidden",
  );
}
