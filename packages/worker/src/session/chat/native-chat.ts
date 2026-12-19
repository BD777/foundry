import {
  externalConnectionDataHome,
  externalConnectionDataHomes,
} from "../session-ambient.js";
import {
  configuredAgentProfiles,
  profileID,
  profileFingerprint,
} from "../../harness/profiles.js";
// Native chat discovery: finds Codex/Claude conversation logs on the local
// filesystem, reads and caches them, and projects them as Foundry chat
// threads. What the log lines mean is native-chat-records.ts.

import { existsSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import type { Stats } from "node:fs";
import { open as openFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { antigravityNativeChatThreadsForWorkspace } from "./antigravity-native-chat.js";
import { nativeChatTranscript } from "./native-chat-transcript.js";
import {
  claudeSessionHandoffContext,
  claudeSessionPreview,
  codexSessionHandoffContext,
  codexSessionPreview,
  conversationActivity,
  nativeChatRecap,
  parseJSONRecord,
} from "./native-chat-records.js";
import type {
  AgentProfileProjection,
  ChatThread,
  NativeHistoryReadPayload,
  WorkerRuntimeId,
  WorkspaceProjection,
} from "@bd777/foundry-protocol";
import type { FileHandle } from "node:fs/promises";
import { isInside, samePath } from "../../platform/paths.js";
import { chatFingerprint } from "./chat-fingerprint.js";
import { foundryStatePath } from "../../platform/state-root.js";
import { writePrivateJSONAtomic } from "../../platform/storage.js";
import { errorMessage } from "../../platform/utils.js";

interface CodexSessionIndexEntry {
  id: string;
  thread_name?: string;
  updated_at?: string;
}

interface NativeChatCandidate {
  archived?: boolean;
  id: string;
  profileFingerprint?: string;
  profileId?: string;
  profileLabel?: string;
  provider: Exclude<WorkerRuntimeId, "mock">;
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

interface NativeChatCacheEntry {
  mtimeMs: number;
  size: number;
  estimatedBytes: number;
  value: Promise<NativeChatCandidate | undefined>;
}

const codexNativeChatCache = new Map<string, NativeChatCacheEntry>();
const claudeNativeChatCache = new Map<string, NativeChatCacheEntry>();
/**
 * The folder each log was started in, read from its first lines alone. Most
 * logs on a device belong to other folders (or to none Foundry knows); they
 * are skipped without parsing their transcript, which keeps the full-chat
 * cache for this device's workspaces: a sync round walks every log, and a
 * byte-bounded cache over all of them is evicted before it is ever reused.
 */
interface LogFolderEntry {
  mtimeMs: number;
  size: number;
  /** Its header is complete, so the folder no longer changes as it grows. */
  settled: boolean;
  folder: string;
  /** The session id its header names, as a full parse reads it. */
  id: string;
}
type LogProvider = Exclude<WorkerRuntimeId, "mock">;
/**
 * Keyed by provider and log: a folder both runtimes' roots reach (CODEX_HOME
 * the same as the Claude config dir) has its logs read under both providers'
 * header rules, and one provider's reading must not stand for the other's.
 */
const headerKey = (provider: LogProvider, sessionPath: string) =>
  `${provider}\0${sessionPath}`;
const logFolders = new Map<string, LogFolderEntry>();
const logFolderEntryLimit = 50_000;
/**
 * Settled headers outlive the process (state root), so a restarted worker
 * does not read the start of every log on the device again. Only logs looked
 * at since it started are written back: a removed log leaves the file.
 */
const logHeadersFile = () => foundryStatePath("native-log-headers.json");
const looked = new Set<string>();
let logHeadersLoadedFrom: string | undefined;
let logHeadersChanged = false;

function loadLogHeaders(): void {
  const path = logHeadersFile();
  if (logHeadersLoadedFrom === path) return;
  logHeadersLoadedFrom = path;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as {
      version?: number;
      headers?: unknown;
    };
    if (value.version !== 2 || !Array.isArray(value.headers)) return;
    for (const item of value.headers) {
      if (!Array.isArray(item)) continue;
      const [provider, log, folder, id] = item as unknown[];
      if (
        (provider !== "codex" && provider !== "claude") ||
        typeof log !== "string" ||
        typeof folder !== "string" ||
        typeof id !== "string"
      )
        continue;
      const key = headerKey(provider, log);
      if (logFolders.has(key)) continue;
      logFolders.set(key, { mtimeMs: 0, size: 0, settled: true, folder, id });
    }
  } catch {
    // None yet, or unreadable: headers are read from the logs again.
  }
}

/**
 * Forgets the headers of logs inside `directory` (a deleted session's), in
 * memory and in the kept file, leaving every other kept header as it is.
 * Returns how many were forgotten.
 */
export function forgetNativeLogHeadersUnder(directory: string): number {
  let forgotten = 0;
  for (const key of [...logFolders.keys()]) {
    const log = key.slice(key.indexOf("\0") + 1);
    if (!isInside(directory, log)) continue;
    logFolders.delete(key);
    looked.delete(key);
    forgotten++;
  }
  const path = logHeadersFile();
  let kept: { version?: number; headers?: unknown };
  try {
    kept = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return forgotten;
  }
  if (kept.version !== 2 || !Array.isArray(kept.headers)) return forgotten;
  const headers = kept.headers.filter(
    (item) =>
      !(
        Array.isArray(item) &&
        typeof item[1] === "string" &&
        isInside(directory, item[1])
      ),
  );
  if (headers.length === kept.headers.length) return forgotten;
  writePrivateJSONAtomic(path, { version: 2, headers });
  return forgotten + kept.headers.length - headers.length;
}

function saveLogHeaders(): void {
  if (!logHeadersChanged) return;
  logHeadersChanged = false;
  const headers: [string, string, string, string][] = [];
  for (const [key, entry] of logFolders)
    if (entry.settled && looked.has(key)) {
      const [provider, log] = key.split("\0") as [string, string];
      headers.push([provider, log, entry.folder, entry.id]);
    }
  try {
    writePrivateJSONAtomic(logHeadersFile(), { version: 2, headers });
  } catch (error) {
    console.warn(`Could not keep native log headers: ${errorMessage(error)}`);
  }
}
/** Keyed by a parsed transcript: the file cache keeps that one object while
 * its log is unchanged, while a chat's candidate is rebuilt every round. */
const nativeChatFingerprints = new WeakMap<
  object,
  { key: string; value: string }
>();
const nativeChatCacheBytes = new WeakMap<
  Map<string, NativeChatCacheEntry>,
  number
>();
// Charged by what an entry keeps (its transcript part), not its log's size:
// charging the log size held a fraction of one workspace's chats, so every
// round parsed them all again (DEV-222).
const nativeChatCacheByteLimit = 160 * 1024 * 1024;
const nativeChatCacheEntryLimit = 1000;
const nativeSessionHeaderByteLimit = 256 * 1024;
// A chat carries its log's latest part of about this size; older parts are
// read a page of this size at a time when someone scrolls up to them.
const nativeSessionTranscriptByteLimit = 1024 * 1024;
// One log line larger than this (a pasted image, say) is left out of a page.
const nativeLogLineLimit = 16 * 1024 * 1024;
// A chat's latest part, or a page, reaches back up to this far for a step
// to show: a long run of tool output or bookkeeping is not a whole page.
const nativeLogReachLimit = 8 * 1024 * 1024;

export interface NativeChatScanStats {
  parsedFiles: number;
  reusedFiles: number;
  /** Logs of summary-only chats, answered from their header alone. */
  summarizedFiles?: number;
}

export interface NativeChatSnapshot {
  chats: ChatThread[];
  fingerprints: Map<string, string>;
  stats: NativeChatScanStats;
}

export async function nativeChatThreadsForWorkspace(
  workspace: WorkspaceProjection,
  profiles: AgentProfileProjection[],
  limit = 60,
  includeIds: ReadonlySet<string> = new Set(),
): Promise<ChatThread[]> {
  return (
    await nativeChatSnapshotForWorkspace(workspace, profiles, limit, includeIds)
  ).chats;
}

export async function nativeChatSnapshotForWorkspace(
  workspace: WorkspaceProjection,
  profiles: AgentProfileProjection[],
  limit = 60,
  includeIds: ReadonlySet<string> = new Set(),
  stats: NativeChatScanStats = { parsedFiles: 0, reusedFiles: 0 },
  summaryOnlyIds: ReadonlySet<string> = new Set(),
): Promise<NativeChatSnapshot> {
  loadLogHeaders();
  const nativeProfiles = new Map<
    Exclude<WorkerRuntimeId, "mock">,
    AgentProfileProjection | undefined
  >([
    ["codex", nativeProfileForRuntime(profiles, "codex")],
    ["claude", nativeProfileForRuntime(profiles, "claude")],
    ["antigravity", nativeProfileForRuntime(profiles, "antigravity")],
  ]);
  const [codexChats, claudeChats, antigravityChats] = await Promise.all([
    codexNativeChatThreadsForWorkspace(workspace, stats, summaryOnlyIds),
    claudeNativeChatThreadsForWorkspace(workspace, stats, summaryOnlyIds),
    antigravityNativeChatThreadsForWorkspace(workspace, summaryOnlyIds),
  ]);
  const candidates = [...codexChats, ...claudeChats, ...antigravityChats]
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    .filter(
      (candidate, index) =>
        index < limit ||
        candidate.archived ||
        includeIds.has(`native_${candidate.provider}_${candidate.id}`),
    );
  const chats = candidates.map((candidate) => {
    const profile = nativeProfiles.get(candidate.provider);
    return {
      id: `native_${candidate.provider}_${candidate.id}`,
      handoffContext: candidate.handoffContext,
      transcript: candidate.transcript,
      ...(candidate.transcriptBefore
        ? { transcriptBefore: candidate.transcriptBefore }
        : {}),
      answerRevision: candidate.answerRevision,
      recentMessages: candidate.recentMessages,
      status: candidate.status,
      archived: candidate.archived,
      nativeSessionId: candidate.id,
      preview: candidate.preview,
      provider: candidate.provider,
      profileFingerprint: candidate.profileFingerprint ?? profile?.fingerprint,
      profileId: candidate.profileId ?? profile?.id,
      profileLabel: candidate.profileLabel ?? profile?.label,
      readonly: false,
      title: candidate.title,
      // Its last conversation activity; lists label it themselves, so
      // time passing never changes what is uploaded.
      updatedAt: candidate.updatedAt.toISOString(),
      workspaceId: workspace.id,
    } satisfies ChatThread;
  });
  const fingerprints = new Map<string, string>();
  for (const chat of chats) fingerprints.set(chat.id, cachedFingerprint(chat));
  // Every log on the device was looked at by now.
  saveLogHeaders();
  return { chats, fingerprints, stats };
}

/**
 * The page of a native chat's log that ends at byte `before`, for someone
 * scrolling back: only a log of this workspace, found by its id among the
 * logs the chat list reads.
 */
export async function nativeChatHistory(
  workspacePath: string,
  provider: Exclude<WorkerRuntimeId, "mock">,
  nativeSessionId: string,
  before: number,
): Promise<NativeHistoryReadPayload> {
  if (provider === "antigravity")
    throw new Error("Antigravity Chat history is delivered through ACP.");
  if (!Number.isSafeInteger(before) || before <= 0)
    throw new Error("before must be a positive byte offset");
  const path = await nativeChatLogPath(
    resolve(workspacePath),
    provider,
    nativeSessionId,
  );
  if (!path) throw new Error("This native chat's log is not on this device.");
  const size = statSync(path).size;
  const page = await readShownWindow(
    path,
    Math.min(before, size),
    provider,
    (transcript) => transcript.length > 0,
  );
  return { transcript: page.transcript, before: page.start };
}

/**
 * readLogWindow, reaching further back (up to nativeLogReachLimit) while
 * what the window shows does not satisfy `enough`.
 */
async function readShownWindow(
  sessionPath: string,
  end: number,
  provider: "codex" | "claude",
  enough: (transcript: NonNullable<ChatThread["transcript"]>) => boolean,
): Promise<LogWindow & { transcript: NonNullable<ChatThread["transcript"]> }> {
  let window = await readLogWindow(
    sessionPath,
    end,
    nativeSessionTranscriptByteLimit,
  );
  let transcript = nativeChatTranscript(window.lines, provider, window.offsets);
  while (
    window.start > 0 &&
    end - window.start < nativeLogReachLimit &&
    !enough(transcript)
  ) {
    const older = await readLogWindow(
      sessionPath,
      window.start,
      nativeSessionTranscriptByteLimit,
    );
    window = {
      lines: [...older.lines, ...window.lines],
      offsets: [...older.offsets, ...window.offsets],
      start: older.start,
    };
    transcript = nativeChatTranscript(window.lines, provider, window.offsets);
  }
  return { ...window, transcript };
}

/** A transcript holds a turn of the conversation, not only its steps. */
function holdsTurn(transcript: NonNullable<ChatThread["transcript"]>): boolean {
  return transcript.some(
    (message) => message.kind === "user" || message.kind === "assistant",
  );
}

export async function nativeChatLogPath(
  workspacePath: string,
  provider: Exclude<WorkerRuntimeId, "mock">,
  id: string,
): Promise<string | undefined> {
  if (provider === "antigravity") return undefined;
  const [homes, folder, depth, cache, parse] =
    provider === "codex"
      ? ([
          codexHomeCandidates(),
          "sessions",
          codexSessionDepth,
          codexNativeChatCache,
          parseCodexSessionCandidate,
        ] as const)
      : ([
          claudeHomeCandidates(),
          "projects",
          claudeSessionDepth,
          claudeNativeChatCache,
          parseClaudeSessionCandidate,
        ] as const);
  loadLogHeaders();
  for (const home of homes) {
    // Both runtimes name a log after its session id.
    const paths = (
      await Promise.all([
        jsonlFiles(resolve(home, folder), 2500, depth),
        jsonlFiles(
          resolve(
            home,
            "archived_sessions",
            provider === "claude" ? "projects" : "",
          ),
          2500,
          depth,
        ),
      ])
    )
      .flat()
      .filter((path) => basename(path).includes(id));
    for (const path of paths) {
      if (!samePath((await logHeader(path, provider)).folder, workspacePath))
        continue;
      const candidate = await cachedNativeChatCandidate(cache, path, parse);
      if (
        candidate?.id === id &&
        samePath(candidate.workspacePath, workspacePath)
      )
        return path;
    }
  }
  return undefined;
}

function nativeProfileForRuntime(
  profiles: AgentProfileProjection[],
  runtime: Exclude<WorkerRuntimeId, "mock">,
): AgentProfileProjection | undefined {
  return (
    profiles.find(
      (profile) =>
        profile.runtime === runtime && profile.connectionType === "local_login",
    ) ?? profiles.find((profile) => profile.runtime === runtime)
  );
}

function cachedFingerprint(chat: ChatThread): string {
  // The file cache skips parsing unchanged logs. Reuse the digest too unless
  // session-index titles, profiles, archive state, or another visible field
  // changed after the transcript was parsed.
  if (!chat.transcript) return chatFingerprint(chat);
  const key = JSON.stringify({ ...chat, transcript: undefined });
  const cached = nativeChatFingerprints.get(chat.transcript);
  if (cached?.key === key) return cached.value;
  const value = chatFingerprint(chat);
  nativeChatFingerprints.set(chat.transcript, { key, value });
  return value;
}

async function codexNativeChatThreadsForWorkspace(
  workspace: WorkspaceProjection,
  stats: NativeChatScanStats,
  summaryOnlyIds: ReadonlySet<string>,
): Promise<NativeChatCandidate[]> {
  const workspacePath = resolve(workspace.localPath);
  const inWorkspace = sameFolderAs(workspacePath);
  const byID = new Map<string, NativeChatCandidate>();

  for (const codexHome of codexHomeCandidates()) {
    const titleIndex = codexSessionIndex(codexHome);
    const sessionsRoot = resolve(codexHome, "sessions");
    const archivedRoot = resolve(codexHome, "archived_sessions");
    const sessionPaths = (
      await Promise.all([
        jsonlFiles(sessionsRoot, 2500, codexSessionDepth),
        jsonlFiles(archivedRoot, 2500, codexSessionDepth),
      ])
    ).flat();
    for (let index = 0; index < sessionPaths.length; index += 1) {
      const sessionPath = sessionPaths[index];
      if (!sessionPath) {
        continue;
      }
      const header = await logHeader(sessionPath, "codex");
      if (!inWorkspace(header.folder)) {
        if (index % 16 === 15) await yieldToEventLoop();
        continue;
      }
      const parsed = summaryOnlyIds.has(`native_codex_${header.id}`)
        ? summaryCandidate(sessionPath, "codex", header, stats)
        : await cachedNativeChatCandidate(
            codexNativeChatCache,
            sessionPath,
            parseCodexSessionCandidate,
            stats,
          );
      if (index % 4 === 3) {
        await yieldToEventLoop();
      }
      if (!parsed || !inWorkspace(parsed.workspacePath)) {
        continue;
      }
      const indexed = titleIndex.get(parsed.id);
      const candidate = {
        ...parsed,
        archived: isInside(archivedRoot, sessionPath),
        title:
          indexed?.thread_name?.trim() || parsed.preview || "Codex session",
      };
      const current = byID.get(candidate.id);
      if (!current || candidate.updatedAt > current.updatedAt) {
        byID.set(candidate.id, candidate);
      }
    }
  }

  return [...byID.values()];
}

async function claudeNativeChatThreadsForWorkspace(
  workspace: WorkspaceProjection,
  stats: NativeChatScanStats,
  summaryOnlyIds: ReadonlySet<string>,
): Promise<NativeChatCandidate[]> {
  const workspacePath = resolve(workspace.localPath);
  const inWorkspace = sameFolderAs(workspacePath);
  const byID = new Map<string, NativeChatCandidate>();

  const externalProfiles = new Map(
    configuredAgentProfiles(workspacePath)
      .filter(
        (profile) =>
          profile.runtime === "claude" && profile.connectionType === "external",
      )
      .map((profile) => [
        resolve(externalConnectionDataHome(profile)),
        profile,
      ]),
  );
  for (const claudeHome of claudeHomeCandidates()) {
    const externalProfile = externalProfiles.get(resolve(claudeHome));
    const projectsRoot = resolve(claudeHome, "projects");
    const archivedRoot = resolve(claudeHome, "archived_sessions", "projects");
    const sessionPaths = (
      await Promise.all([
        jsonlFiles(projectsRoot, 2500, claudeSessionDepth),
        jsonlFiles(archivedRoot, 2500, claudeSessionDepth),
      ])
    ).flat();
    for (let index = 0; index < sessionPaths.length; index += 1) {
      const sessionPath = sessionPaths[index];
      if (!sessionPath) {
        continue;
      }
      const header = await logHeader(sessionPath, "claude");
      if (!inWorkspace(header.folder)) {
        if (index % 16 === 15) await yieldToEventLoop();
        continue;
      }
      const candidate = summaryOnlyIds.has(`native_claude_${header.id}`)
        ? summaryCandidate(sessionPath, "claude", header, stats)
        : await cachedNativeChatCandidate(
            claudeNativeChatCache,
            sessionPath,
            parseClaudeSessionCandidate,
            stats,
          );
      if (index % 4 === 3) {
        await yieldToEventLoop();
      }
      if (!candidate || !inWorkspace(candidate.workspacePath)) {
        continue;
      }
      const current = byID.get(candidate.id);
      if (!current || candidate.updatedAt > current.updatedAt) {
        byID.set(candidate.id, {
          ...candidate,
          ...(externalProfile
            ? {
                profileId: profileID(externalProfile),
                profileLabel: externalProfile.label,
                profileFingerprint: profileFingerprint(externalProfile),
              }
            : {}),
          archived: isInside(archivedRoot, sessionPath),
        });
      }
    }
  }

  return [...byID.values()];
}

/**
 * samePath against one folder, answered once per distinct path: a scan
 * compares thousands of logs that name a handful of folders, and each fresh
 * answer resolves both paths on disk (network round trips on a share).
 */
function sameFolderAs(folder: string): (path: string) => boolean {
  const answers = new Map<string, boolean>();
  return (path) => {
    let answer = answers.get(path);
    if (answer === undefined) {
      answer = samePath(path, folder);
      answers.set(path, answer);
    }
    return answer;
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveYield) => setImmediate(resolveYield));
}

export function claudeHomeCandidates(): string[] {
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR,
    ...externalConnectionDataHomes(),
    resolve(homedir(), ".claude"),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(candidates.map((value) => resolve(value)))].filter(
    (value) => existsSync(value),
  );
}

export function codexHomeCandidates(): string[] {
  const candidates = [
    process.env.CODEX_HOME,
    resolve(homedir(), ".codex-personal"),
    resolve(homedir(), ".codex"),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(candidates.map((value) => resolve(value)))].filter(
    (value) => existsSync(value),
  );
}

function codexSessionIndex(
  codexHome: string,
): Map<string, CodexSessionIndexEntry> {
  const index = new Map<string, CodexSessionIndexEntry>();
  const indexPath = resolve(codexHome, "session_index.jsonl");
  if (!existsSync(indexPath)) {
    return index;
  }
  for (const line of readFileSync(indexPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const record = JSON.parse(line) as CodexSessionIndexEntry;
      if (record.id) {
        index.set(record.id, record);
      }
    } catch {
      // Ignore malformed local index rows.
    }
  }
  return index;
}

// How deep session logs sit below their root: Claude keeps a session at
// projects/<project>/<id>.jsonl (deeper files are its subagents and tool
// results, not chats); Codex at sessions/<yyyy>/<mm>/<dd>/<file>.jsonl.
const claudeSessionDepth = 2;
const codexSessionDepth = 5;
// One listing serves every workspace synced in the same round.
const listingReuseMs = 5000;
let listingsRevision = 0;
export function invalidateNativeChatListings(): void {
  listings.clear();
  listingsRevision += 1;
}

export function nativeChatListingsRevision(): number {
  return listingsRevision;
}

const listings = new Map<string, { at: number; files: Promise<string[]> }>();

/**
 * The newest session logs under root, at most `depth` levels down. It walks
 * asynchronously and yields between directories, so a large history never
 * keeps the worker from answering the server.
 */
function jsonlFiles(
  root: string,
  limit: number,
  depth: number,
): Promise<string[]> {
  const key = `${root}\0${limit}\0${depth}`;
  const reused = listings.get(key);
  if (reused && Date.now() - reused.at < listingReuseMs) return reused.files;
  const files = walkJsonlFiles(root, limit, depth);
  listings.set(key, { at: Date.now(), files });
  void files.catch(() => listings.delete(key));
  return files;
}

async function walkJsonlFiles(
  root: string,
  limit: number,
  depth: number,
): Promise<string[]> {
  if (!existsSync(root)) {
    return [];
  }
  const paths: string[] = [];
  const stack: { dir: string; level: number }[] = [{ dir: root, level: 0 }];
  while (stack.length > 0) {
    const { dir, level } = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (level + 1 < depth) stack.push({ dir: entryPath, level: level + 1 });
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        paths.push(entryPath);
      }
    }
    await yieldToEventLoop();
  }
  // Callers order chats by their own activity; only a cut needs the newest.
  if (paths.length <= limit) return paths;
  const files: { path: string; mtimeMs: number }[] = [];
  for (const [index, path] of paths.entries()) {
    try {
      files.push({ path, mtimeMs: (await stat(path)).mtimeMs });
    } catch {
      continue;
    }
    if (index % 256 === 255) await yieldToEventLoop();
  }
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((file) => file.path);
}

async function cachedNativeChatCandidate(
  cache: Map<string, NativeChatCacheEntry>,
  sessionPath: string,
  parse: (
    path: string,
    stat: Stats,
  ) => Promise<NativeChatCandidate | undefined>,
  stats: NativeChatScanStats = { parsedFiles: 0, reusedFiles: 0 },
): Promise<NativeChatCandidate | undefined> {
  let stat: Stats;
  try {
    stat = statSync(sessionPath);
  } catch {
    deleteCachedNativeChat(cache, sessionPath);
    return undefined;
  }
  const existing = cache.get(sessionPath);
  if (
    existing &&
    existing.mtimeMs === stat.mtimeMs &&
    existing.size === stat.size
  ) {
    stats.reusedFiles += 1;
    // Refresh insertion order for the byte-bounded cache.
    cache.delete(sessionPath);
    cache.set(sessionPath, existing);
    return existing.value;
  }
  stats.parsedFiles += 1;
  const value = parse(sessionPath, stat);
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    estimatedBytes: Math.min(stat.size, nativeSessionTranscriptByteLimit),
    value,
  };
  setCachedNativeChat(cache, sessionPath, entry);
  void value.then(
    (candidate) => {
      if (cache.get(sessionPath) !== entry) return;
      const kept = retainedBytes(candidate);
      nativeChatCacheBytes.set(
        cache,
        (nativeChatCacheBytes.get(cache) ?? 0) - entry.estimatedBytes + kept,
      );
      entry.estimatedBytes = kept;
      evictNativeChats(cache);
    },
    () => {
      if (cache.get(sessionPath) === entry) {
        deleteCachedNativeChat(cache, sessionPath);
      }
    },
  );
  return value;
}

function setCachedNativeChat(
  cache: Map<string, NativeChatCacheEntry>,
  path: string,
  entry: NativeChatCacheEntry,
): void {
  deleteCachedNativeChat(cache, path);
  cache.set(path, entry);
  nativeChatCacheBytes.set(
    cache,
    (nativeChatCacheBytes.get(cache) ?? 0) + entry.estimatedBytes,
  );
  evictNativeChats(cache);
}

/** What a parsed log keeps in memory, roughly; a log that is no chat, little. */
function retainedBytes(candidate: NativeChatCandidate | undefined): number {
  if (!candidate) return 256;
  return (
    1024 +
    JSON.stringify(candidate.transcript ?? []).length +
    (candidate.handoffContext?.length ?? 0) +
    JSON.stringify(candidate.recentMessages ?? []).length
  );
}

function evictNativeChats(cache: Map<string, NativeChatCacheEntry>): void {
  while (
    cache.size > nativeChatCacheEntryLimit ||
    (nativeChatCacheBytes.get(cache) ?? 0) > nativeChatCacheByteLimit
  ) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    deleteCachedNativeChat(cache, oldest);
  }
}

function deleteCachedNativeChat(
  cache: Map<string, NativeChatCacheEntry>,
  path: string,
): void {
  const entry = cache.get(path);
  if (!entry) return;
  cache.delete(path);
  nativeChatCacheBytes.set(
    cache,
    Math.max(0, (nativeChatCacheBytes.get(cache) ?? 0) - entry.estimatedBytes),
  );
}

async function readSessionPrefixLines(
  sessionPath: string,
  fileSize: number,
  byteLimit: number,
): Promise<string[]> {
  const byteLength = Math.min(fileSize, byteLimit);
  if (byteLength <= 0) {
    return [];
  }
  const file = await openFile(sessionPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(byteLength);
    const { bytesRead } = await file.read(buffer, 0, byteLength, 0);
    let text = buffer.toString("utf8", 0, bytesRead);
    if (bytesRead < fileSize) {
      const finalNewline = text.lastIndexOf("\n");
      if (finalNewline >= 0) {
        text = text.slice(0, finalNewline);
      }
    }
    return text.split(/\r?\n/).filter(Boolean);
  } finally {
    await file.close();
  }
}

/** Complete lines of a log and the byte offset each starts at. */
interface LogWindow {
  lines: string[];
  offsets: number[];
  /** Where the first line starts: the next older window ends here. */
  start: number;
}

/**
 * The complete lines of a log that end at `end` (a line boundary, or the
 * log's size), about `byteLimit` bytes of them. A window always holds at
 * least the line ending at `end`, however long, unless it is longer than
 * nativeLogLineLimit: then the window is empty and starts where that line
 * does, so paging goes on past it.
 */
async function readLogWindow(
  sessionPath: string,
  end: number,
  byteLimit: number,
): Promise<LogWindow> {
  const file = await openFile(sessionPath, "r");
  try {
    let start = Math.max(0, end - byteLimit);
    if (start > 0) {
      const boundary = await lineStartFrom(file, start, end);
      start = boundary < end ? boundary : await lineStartBefore(file, end);
    }
    if (end - start > nativeLogLineLimit)
      return { lines: [], offsets: [], start };
    const buffer = Buffer.allocUnsafe(end - start);
    const { bytesRead } = await file.read(buffer, 0, end - start, start);
    const lines: string[] = [];
    const offsets: number[] = [];
    let from = 0;
    while (from < bytesRead) {
      const newline = buffer.indexOf(0x0a, from);
      const to = newline < 0 || newline >= bytesRead ? bytesRead : newline;
      const line = buffer.toString("utf8", from, to).replace(/\r$/, "");
      if (line) {
        lines.push(line);
        offsets.push(start + from);
      }
      from = to + 1;
    }
    return { lines, offsets, start };
  } finally {
    await file.close();
  }
}

const scanChunk = 64 * 1024;

/** The first line start at or after `position`, or `end` when none is. */
async function lineStartFrom(
  file: FileHandle,
  position: number,
  end: number,
): Promise<number> {
  const buffer = Buffer.allocUnsafe(scanChunk);
  // A line starts at `position` when the byte before it ends a line.
  for (let at = position - 1; at < end; at += scanChunk) {
    const length = Math.min(scanChunk, end - at);
    const { bytesRead } = await file.read(buffer, 0, length, at);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline >= 0) return at + newline + 1;
    if (bytesRead < length) break;
  }
  return end;
}

/** Where the line that ends at `end` starts. */
async function lineStartBefore(file: FileHandle, end: number): Promise<number> {
  const buffer = Buffer.allocUnsafe(scanChunk);
  // The byte before `end` is that line's own newline.
  let to = end - 1;
  while (to > 0) {
    const at = Math.max(0, to - scanChunk);
    const { bytesRead } = await file.read(buffer, 0, to - at, at);
    const newline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (newline >= 0) return at + newline + 1;
    to = at;
  }
  return 0;
}

function codexHeaderFolder(lines: readonly string[]): string {
  const meta = lines[0] ? parseJSONRecord(lines[0]) : undefined;
  if (
    meta?.type !== "session_meta" ||
    !meta.payload ||
    typeof meta.payload !== "object"
  ) {
    return "";
  }
  const cwd = (meta.payload as Record<string, unknown>).cwd;
  return typeof cwd === "string" && cwd ? resolve(cwd) : "";
}

const claudeHeaderLineLimit = 200;

function claudeHeaderFolder(lines: readonly string[]): string {
  let folder = "";
  for (const line of lines.slice(0, claudeHeaderLineLimit)) {
    const cwd = parseJSONRecord(line)?.cwd;
    if (typeof cwd === "string" && cwd) folder = resolve(cwd);
  }
  return folder;
}

interface LogHeader {
  folder: string;
  id: string;
}

/** Header reads under way: the workspaces a round scans side by side share
 * one read of each log instead of one each. */
const headerReads = new Map<string, Promise<LogHeader>>();

/** The folder a log belongs to ("" when its header names none yet) and the
 * session id it names. */
function logHeader(
  sessionPath: string,
  provider: LogProvider,
): Promise<LogHeader> | LogHeader {
  const key = headerKey(provider, sessionPath);
  looked.add(key);
  // A complete header never changes: no stat for it (most logs every round).
  const known = logFolders.get(key);
  if (known?.settled) return known;
  const pending = headerReads.get(key);
  if (pending) return pending;
  const read = readLogHeader(sessionPath, provider, known).finally(() =>
    headerReads.delete(key),
  );
  headerReads.set(key, read);
  return read;
}

async function readLogHeader(
  sessionPath: string,
  provider: LogProvider,
  known: LogFolderEntry | undefined,
): Promise<LogHeader> {
  const key = headerKey(provider, sessionPath);
  let stat: Stats;
  try {
    stat = statSync(sessionPath);
  } catch {
    logFolders.delete(key);
    return { folder: "", id: "" };
  }
  if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
    return known;
  }
  const lines = await readSessionPrefixLines(
    sessionPath,
    stat.size,
    nativeSessionHeaderByteLimit,
  );
  const folder =
    provider === "codex" ? codexHeaderFolder(lines) : claudeHeaderFolder(lines);
  const settled =
    provider === "codex"
      ? Boolean(folder)
      : lines.length >= claudeHeaderLineLimit ||
        stat.size >= nativeSessionHeaderByteLimit;
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    settled,
    folder,
    id: headerSessionId(lines, provider, sessionPath),
  };
  logFolders.delete(key);
  logFolders.set(key, entry);
  if (settled) logHeadersChanged = true;
  while (logFolders.size > logFolderEntryLimit) {
    const oldest = logFolders.keys().next().value;
    if (oldest === undefined) break;
    logFolders.delete(oldest);
  }
  return entry;
}

/** The session id a log's header names, the same for every reader. */
function headerSessionId(
  lines: readonly string[],
  provider: Exclude<WorkerRuntimeId, "mock">,
  sessionPath: string,
): string {
  if (provider === "codex") {
    const payload = lines[0] ? parseJSONRecord(lines[0])?.payload : undefined;
    if (!payload || typeof payload !== "object") return "";
    const record = payload as Record<string, unknown>;
    return typeof record.session_id === "string"
      ? record.session_id
      : typeof record.id === "string"
        ? record.id
        : "";
  }
  let id = "";
  for (const line of lines.slice(0, claudeHeaderLineLimit)) {
    const sessionID = parseJSONRecord(line)?.sessionId;
    if (typeof sessionID === "string" && sessionID) id = sessionID;
  }
  if (id) return id;
  const filename = basename(sessionPath);
  return filename.endsWith(".jsonl")
    ? filename.slice(0, -".jsonl".length)
    : filename;
}

/**
 * A chat only its archive state is wanted of (the server never keeps it: a
 * Foundry session owns it, or it was deleted): its header and the log's time,
 * without reading or redacting its transcript. Its log's time orders it among
 * the others, standing in for its last activity.
 */
function summaryCandidate(
  sessionPath: string,
  provider: Exclude<WorkerRuntimeId, "mock">,
  header: LogHeader,
  stats: NativeChatScanStats,
): NativeChatCandidate | undefined {
  if (!header.id) return undefined;
  let mtime: Date;
  try {
    mtime = statSync(sessionPath).mtime;
  } catch {
    return undefined;
  }
  stats.summarizedFiles = (stats.summarizedFiles ?? 0) + 1;
  return {
    id: header.id,
    provider,
    title: "",
    preview: "",
    updatedAt: mtime,
    workspacePath: header.folder,
  };
}

async function parseCodexSessionCandidate(
  sessionPath: string,
  stat: Stats,
): Promise<NativeChatCandidate | undefined> {
  const lines = await readSessionPrefixLines(
    sessionPath,
    stat.size,
    nativeSessionHeaderByteLimit,
  );
  if (lines.length === 0) {
    return undefined;
  }

  const cwd = codexHeaderFolder(lines);
  if (!cwd) {
    return undefined;
  }
  const id = headerSessionId(lines, "codex", sessionPath);
  if (!id) {
    return undefined;
  }

  const preview = codexSessionPreview(lines) || "Codex native session";
  const latest = await readShownWindow(
    sessionPath,
    stat.size,
    "codex",
    holdsTurn,
  );
  const { activityAt: tailActivity, ...recap } = nativeChatRecap(
    latest.lines,
    "codex",
    stat.mtime,
  );
  const activityAt = conversationActivity(tailActivity, lines, "codex");
  if (!activityAt) return undefined;
  return {
    handoffContext: codexSessionHandoffContext(lines),
    transcript: latest.transcript,
    ...(latest.start > 0 ? { transcriptBefore: latest.start } : {}),
    ...recap,
    id,
    preview,
    provider: "codex",
    title: preview || "Codex session",
    updatedAt: activityAt,
    workspacePath: cwd,
  };
}

async function parseClaudeSessionCandidate(
  sessionPath: string,
  stat: Stats,
): Promise<NativeChatCandidate | undefined> {
  const headerLines = await readSessionPrefixLines(
    sessionPath,
    stat.size,
    nativeSessionHeaderByteLimit,
  );
  const workspacePath = claudeHeaderFolder(headerLines);
  const id = headerSessionId(headerLines, "claude", sessionPath);
  if (!id || !workspacePath) {
    return undefined;
  }

  const lines = headerLines;
  const preview = claudeSessionPreview(lines) || "Claude native session";
  const latest = await readShownWindow(
    sessionPath,
    stat.size,
    "claude",
    holdsTurn,
  );
  const { activityAt: tailActivity, ...recap } = nativeChatRecap(
    latest.lines,
    "claude",
    stat.mtime,
  );
  const activityAt = conversationActivity(tailActivity, lines, "claude");
  if (!activityAt) return undefined;
  return {
    handoffContext: claudeSessionHandoffContext(lines),
    transcript: latest.transcript,
    ...(latest.start > 0 ? { transcriptBefore: latest.start } : {}),
    ...recap,
    id,
    preview,
    provider: "claude",
    title: preview || "Claude session",
    updatedAt: activityAt,
    workspacePath,
  };
}
