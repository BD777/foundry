import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatThread, WorkspaceProjection } from "@bd777/foundry-protocol";
import { antigravityHome } from "../../harness/native/antigravity.js";
import { configuredAgentProfiles, profileID } from "../../harness/profiles.js";
import { samePath } from "../../platform/paths.js";
import { nativeChatTranscript } from "./native-chat-transcript.js";

export interface AntigravityNativeChatCandidate {
  archived?: boolean;
  id: string;
  provider: "antigravity";
  profileFingerprint?: string;
  profileId?: string;
  profileLabel?: string;
  title: string;
  preview: string;
  handoffContext?: string;
  transcript?: ChatThread["transcript"];
  transcriptBefore?: number;
  answerRevision?: string;
  recentMessages?: ChatThread["recentMessages"];
  status?: ChatThread["status"];
  updatedAt: Date;
  workspacePath: string;
}

interface SummaryRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  step_count?: number;
  last_modified_time?: string;
  workspace_uris?: string;
  status?: string;
  parent_conversation_id?: string;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  transcript: ChatThread["transcript"];
}

const transcriptCache = new Map<string, CacheEntry>();

function antigravityAppDataRoots(workspacePath: string): Array<{
  appDataDir: string;
  profileId?: string;
  profileLabel?: string;
}> {
  const seen = new Set<string>();
  const roots: Array<{
    appDataDir: string;
    profileId?: string;
    profileLabel?: string;
  }> = [];
  const add = (dir: string, profileId?: string, profileLabel?: string) => {
    const resolved = resolve(dir);
    if (
      seen.has(resolved) ||
      !existsSync(join(resolved, "conversation_summaries.db"))
    )
      return;
    seen.add(resolved);
    roots.push({ appDataDir: resolved, profileId, profileLabel });
  };
  for (const profile of configuredAgentProfiles(workspacePath)) {
    if (profile.runtime !== "antigravity") continue;
    const pid = profileID(profile);
    add(
      join(antigravityHome(pid), ".gemini", "antigravity-cli"),
      pid,
      profile.label,
    );
  }
  add(
    join(antigravityHome("antigravity_local"), ".gemini", "antigravity-cli"),
    "antigravity_local",
  );
  add(join(homedir(), ".gemini", "antigravity-cli"));
  return roots;
}

function matchesWorkspace(
  workspaceUrisJson: string | undefined,
  workspacePath: string,
): boolean {
  if (!workspaceUrisJson) return false;
  let uris: unknown;
  try {
    uris = JSON.parse(workspaceUrisJson);
  } catch {
    return false;
  }
  if (!Array.isArray(uris)) return false;
  for (const uri of uris) {
    if (typeof uri !== "string") continue;
    try {
      const local = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
      if (samePath(local, workspacePath)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function querySummaryRows(dbPath: string): Promise<SummaryRow[]> {
  try {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (
        path: string,
        opts?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(): SummaryRow[] };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id FROM conversation_summaries WHERE step_count > 0 AND (parent_conversation_id IS NULL OR parent_conversation_id = '') ORDER BY last_modified_time DESC LIMIT 120",
        )
        .all();
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

async function loadAntigravityTranscript(
  transcriptPath: string,
): Promise<ChatThread["transcript"]> {
  try {
    const info = await stat(transcriptPath);
    const cached = transcriptCache.get(transcriptPath);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
      return cached.transcript;
    const raw = await readFile(transcriptPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const transcript = nativeChatTranscript(lines, "antigravity");
    if (transcriptCache.size > 200) transcriptCache.clear();
    transcriptCache.set(transcriptPath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      transcript,
    });
    return transcript;
  } catch {
    return undefined;
  }
}

export async function antigravityNativeChatThreadsForWorkspace(
  workspace: WorkspaceProjection,
  summaryOnlyIds: ReadonlySet<string> = new Set(),
): Promise<AntigravityNativeChatCandidate[]> {
  const workspacePath = resolve(workspace.localPath);
  const roots = antigravityAppDataRoots(workspacePath);
  if (!roots.length) return [];

  const seenIds = new Set<string>();
  const results: AntigravityNativeChatCandidate[] = [];

  for (const root of roots) {
    const dbPath = join(root.appDataDir, "conversation_summaries.db");
    const rows = await querySummaryRows(dbPath);
    for (const row of rows) {
      const id = row.conversation_id?.trim();
      if (!id || seenIds.has(id)) continue;
      if (!matchesWorkspace(row.workspace_uris, workspacePath)) continue;
      seenIds.add(id);

      const updatedAtMs = row.last_modified_time
        ? Date.parse(row.last_modified_time)
        : NaN;
      const updatedAt = Number.isFinite(updatedAtMs)
        ? new Date(updatedAtMs)
        : new Date();

      const summaryOnly = summaryOnlyIds.has(`native_antigravity_${id}`);
      const transcriptPath = join(
        root.appDataDir,
        "brain",
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const transcript =
        !summaryOnly && existsSync(transcriptPath)
          ? await loadAntigravityTranscript(transcriptPath)
          : undefined;

      const lastUser = transcript
        ? [...transcript].reverse().find((m) => m.kind === "user")
        : undefined;
      const lastAssistant = transcript
        ? [...transcript].reverse().find((m) => m.kind === "assistant")
        : undefined;
      const title =
        row.title?.trim() ||
        row.preview?.trim().slice(0, 80) ||
        lastUser?.text.trim().slice(0, 80) ||
        "Antigravity chat";
      const preview =
        lastAssistant?.text.trim().slice(0, 240) ||
        row.preview?.trim().slice(0, 240) ||
        title;

      results.push({
        id,
        provider: "antigravity",
        profileId: root.profileId,
        profileLabel: root.profileLabel,
        title,
        preview,
        transcript,
        status:
          row.status && /RUNNING/i.test(row.status) ? "running" : undefined,
        updatedAt,
        workspacePath,
      });
    }
  }
  return results;
}
