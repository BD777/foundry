// What this worker has uploaded of each native chat, per server and
// workspace, kept in its state root: a restarted or updated worker sends only
// the chats that changed since, not every chat with its full transcript.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ChatThread } from "@bd777/foundry-protocol";
import { foundryStatePath } from "../platform/state-root.js";
import { writePrivateJSONAtomic } from "../platform/storage.js";
import { getJSON } from "../transport/server-http.js";
import { errorMessage } from "../platform/utils.js";
import { chatFingerprint } from "../session/chat/chat-fingerprint.js";

export { chatFingerprint } from "../session/chat/chat-fingerprint.js";

/** Uploads remembered per server and workspace; the oldest go first. */
const uploadsKept = 5000;

interface ChatUploadsFile {
  version: 1;
  serverURL: string;
  workspaceId: string;
  /** Chat id to the fingerprint of the content last uploaded. */
  uploaded: Record<string, string>;
  /** Chats the server said it never keeps. */
  refused: string[];
  nativeArchiveStates?: Record<string, boolean>;
}

export interface ChatUploads {
  uploaded: Map<string, string>;
  refused: Set<string>;
  nativeArchiveStates: Map<string, boolean>;
  /** Whether a record was found: false on a first run, e.g. after updating. */
  recorded: boolean;
  /** Whether this process compared the record with the server's chats. */
  reconciled: boolean;
  save(): void;
}

function uploadsPath(serverURL: string, workspaceId: string): string {
  const key = createHash("sha256")
    .update(`${serverURL}\n${workspaceId}`)
    .digest("hex")
    .slice(0, 40);
  return foundryStatePath("chat-uploads", `${key}.json`);
}

function readUploadsFile(
  path: string,
  serverURL: string,
  workspaceId: string,
): ChatUploadsFile | undefined {
  try {
    const value = JSON.parse(
      readFileSync(path, "utf8"),
    ) as Partial<ChatUploadsFile>;
    if (
      value.version === 1 &&
      value.serverURL === serverURL &&
      value.workspaceId === workspaceId &&
      value.uploaded &&
      typeof value.uploaded === "object" &&
      Array.isArray(value.refused)
    )
      return value as ChatUploadsFile;
  } catch {
    // Missing or unreadable: no record.
  }
  return undefined;
}

const loaded = new Map<string, ChatUploads>();

/** The upload record of a server and workspace, read once per process. */
export function chatUploads(
  serverURL: string,
  workspaceId: string,
): ChatUploads {
  const path = uploadsPath(serverURL, workspaceId);
  const known = loaded.get(path);
  if (known) return known;
  const file = readUploadsFile(path, serverURL, workspaceId);
  const uploads: ChatUploads = {
    uploaded: new Map(
      Object.entries(file?.uploaded ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    refused: new Set(
      (file?.refused ?? []).filter((id) => typeof id === "string"),
    ),
    nativeArchiveStates: new Map(
      Object.entries(file?.nativeArchiveStates ?? {}).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
      ),
    ),
    recorded: Boolean(file),
    reconciled: false,
    save() {
      for (const id of [...this.uploaded.keys()].slice(
        0,
        Math.max(0, this.uploaded.size - uploadsKept),
      ))
        this.uploaded.delete(id);
      const refused = [...this.refused].slice(-uploadsKept);
      try {
        writePrivateJSONAtomic(path, {
          version: 1,
          serverURL,
          workspaceId,
          uploaded: Object.fromEntries(this.uploaded),
          refused,
          nativeArchiveStates: Object.fromEntries(
            [...new Set([...refused, ...this.uploaded.keys()])]
              .filter((id) => this.nativeArchiveStates.has(id))
              .map((id) => [id, this.nativeArchiveStates.get(id)!]),
          ),
        } satisfies ChatUploadsFile);
        this.recorded = true;
      } catch (error) {
        // Chats still sync; a restart would only send them once more.
        console.warn(
          `Could not record the chats uploaded to ${serverURL}: ${errorMessage(error)}`,
        );
      }
    },
  };
  loaded.set(path, uploads);
  return uploads;
}

/** Records an upload, the newest last. */
export function rememberUpload(
  uploads: ChatUploads,
  chat: ChatThread,
  fingerprint = chatFingerprint(chat),
): void {
  uploads.uploaded.delete(chat.id);
  uploads.uploaded.set(chat.id, fingerprint);
  uploads.nativeArchiveStates.set(chat.id, Boolean(chat.archived));
}

/** What the server holds of a native chat (GET /api/daemon/chats/digests). */
interface ServerChatDigest {
  id: string;
  updatedAt?: string;
  status?: string;
  answerRevision?: string;
  title?: string;
  preview?: string;
  transcriptMessages?: number;
}

/**
 * Compares the record with what the server holds, once per connection to
 * the server, a while after it starts (see syncNativeChats). A chat the
 * server does not hold (its data was reset or lost) is sent again, and so
 * is one recorded as uploaded as it is here whose transcript the server
 * holds with another number of messages (it lost the transcript: a server
 * rolled back, or one that kept an older copy). On a first run without a
 * record (the first after updating from a worker that kept none, or a lost
 * state root), the chats the server already holds as they are here count
 * as uploaded: same activity time, status, answer, title, preview and
 * transcript length, a transcript included. Unanswered, it is asked again
 * with the next sync.
 */
export async function reconcileWithServer(
  serverURL: string,
  workspaceId: string,
  uploads: ChatUploads,
  chats: readonly ChatThread[],
  transcriptMessages: ReadonlyMap<string, number> = new Map(),
  fingerprints: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const { chats: digests } = await getJSON<{ chats: ServerChatDigest[] }>(
    serverURL,
    `/api/daemon/chats/digests?workspaceId=${encodeURIComponent(workspaceId)}`,
  );
  uploads.reconciled = true;
  const held = new Map(digests.map((digest) => [digest.id, digest]));
  for (const chat of chats) {
    const digest = held.get(chat.id);
    if (!digest) {
      uploads.uploaded.delete(chat.id);
      continue;
    }
    const messages =
      transcriptMessages.get(chat.id) ?? chat.transcript?.length ?? 0;
    if (uploads.recorded) {
      if (
        messages > 0 &&
        digest.transcriptMessages !== undefined &&
        digest.transcriptMessages !== messages &&
        uploads.uploaded.get(chat.id) ===
          (fingerprints.get(chat.id) ?? chatFingerprint(chat))
      )
        uploads.uploaded.delete(chat.id);
      continue;
    }
    if (
      messages > 0 &&
      digest.transcriptMessages === messages &&
      (digest.updatedAt ?? "") === (chat.updatedAt ?? "") &&
      (digest.status ?? "") === (chat.status ?? "") &&
      (digest.answerRevision ?? "") === (chat.answerRevision ?? "") &&
      (digest.title ?? "") === chat.title &&
      (digest.preview ?? "") === chat.preview
    )
      rememberUpload(uploads, chat, fingerprints.get(chat.id));
  }
}
