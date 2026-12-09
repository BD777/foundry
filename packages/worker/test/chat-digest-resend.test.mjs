import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "digest-resend-"));
// Discovery must inspect only synthetic native homes.
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
const { chatFingerprint, chatUploads, reconcileWithServer, rememberUpload } =
  await import("../dist/daemon/chat-uploads.js");
const { initWorkspace } = await import("../dist/workspace/workspaces.js");
const { connectionChatComparison, syncNativeChats } =
  await import("../dist/daemon/workspace-ops.js");

function chat(id, messages) {
  return {
    id,
    title: id,
    preview: "",
    updatedAt: "2026-12-09T05:00:00Z",
    transcript: Array.from({ length: messages }, (_, index) => ({
      id: `m${index}`,
      kind: index % 2 ? "assistant" : "user",
      text: `message ${index}`,
    })),
  };
}

/**
 * A server that keeps what it is sent as the real one does: a chat's
 * transcript length from its last full upload. It counts digest requests.
 */
async function chatServer(t) {
  const digests = new Map();
  const posts = [];
  let digestRequests = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      if (request.method === "GET") {
        digestRequests += 1;
        response.end(
          JSON.stringify({
            chats: [...digests].map(([id, transcriptMessages]) => ({
              id,
              transcriptMessages,
            })),
          }),
        );
        return;
      }
      const sync = JSON.parse(body);
      posts.push(sync);
      for (const sent of sync.chats)
        if (sent.transcript) digests.set(sent.id, sent.transcript.length);
        else if (!digests.has(sent.id)) digests.set(sent.id, 0);
      response.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    digests,
    posts,
    digestRequests: () => digestRequests,
  };
}

// A chat this worker recorded as uploaded, whose transcript the server
// holds with fewer messages (a server rolled back past a storage change),
// is sent again; chats the server holds as sent stay recorded.
test("a recorded chat the server lost transcript messages of is sent again once", async (t) => {
  const server = await chatServer(t);
  const uploads = chatUploads(server.url, "ws_digest_resend");
  const lost = chat("lost", 3);
  const kept = chat("kept", 2);
  const chats = [lost, kept];
  const counts = new Map(
    chats.map((value) => [value.id, value.transcript.length]),
  );
  for (const value of chats) rememberUpload(uploads, value);
  uploads.save();
  assert.equal(uploads.recorded, true);

  server.digests.set("lost", 1);
  server.digests.set("kept", 2);
  await reconcileWithServer(
    server.url,
    "ws_digest_resend",
    uploads,
    chats,
    counts,
  );
  assert.equal(
    uploads.uploaded.has("lost"),
    false,
    "the chat the server lost messages of is sent again",
  );
  assert.equal(
    uploads.uploaded.get("kept"),
    chatFingerprint(kept),
    "a chat the server holds as sent stays recorded",
  );

  // The sync sent it in full and recorded it; the server holds it now.
  rememberUpload(uploads, lost);
  server.digests.set("lost", 3);
  await reconcileWithServer(
    server.url,
    "ws_digest_resend",
    uploads,
    chats,
    counts,
  );
  assert.equal(uploads.uploaded.get("lost"), chatFingerprint(lost));

  // A chat that changed here since its upload is sent anyway, by its
  // fingerprint; the comparison leaves its record alone.
  await reconcileWithServer(
    server.url,
    "ws_digest_resend",
    uploads,
    [chat("lost", 4), kept],
    new Map([
      ["lost", 4],
      ["kept", 2],
    ]),
  );
  assert.equal(uploads.uploaded.get("lost"), chatFingerprint(lost));
});

function claudeSession(workspace, id, text) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "p");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(
    path,
    [
      { type: "user", message: { role: "user", content: text } },
      { type: "assistant", message: { role: "assistant", content: "reply" } },
    ]
      .map((line) =>
        JSON.stringify({
          sessionId: id,
          cwd: workspace,
          timestamp: "2026-10-01T00:00:00Z",
          ...line,
        }),
      )
      .join("\n") + "\n",
  );
  return path;
}

function reply(workspace, path, id, text) {
  appendFileSync(
    path,
    `${JSON.stringify({
      sessionId: id,
      cwd: workspace,
      timestamp: "2026-10-02T00:00:00Z",
      type: "assistant",
      message: { role: "assistant", content: text },
    })}\n`,
  );
}

// The server loses a transcript at a restart, which workers see only as a
// reconnect: a sync of each connection, once the comparison is due, compares
// the record with the server once, and sends the lost transcript in full
// again. Further syncs on the same connection ask nothing, whatever the
// server reports.
test(
  "each connection compares the upload record with the server once",
  { timeout: 60000 },
  async (t) => {
    const server = await chatServer(t);
    const workspace = join(root, "ws");
    mkdirSync(workspace);
    initWorkspace(workspace);
    const id = "44444444-4444-4444-4444-444444444444";
    claudeSession(workspace, id, "hello");

    const first = connectionChatComparison(0);
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, first),
      1,
    );
    assert.equal(server.digestRequests(), 1);
    const [chatId] = [...server.digests.keys()];
    const messages = server.digests.get(chatId);
    assert.ok(messages > 0, "the chat went up with its transcript");

    // The server loses the transcript. The same connection does not ask
    // again, so it sends nothing.
    server.digests.set(chatId, 0);
    server.posts.length = 0;
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, first),
      0,
    );
    assert.equal(server.digestRequests(), 1, "one comparison per connection");
    assert.equal(server.posts.length, 0);

    // A reconnect, same worker process: compared once, sent in full again.
    const second = connectionChatComparison(0);
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, second),
      1,
    );
    assert.equal(server.digestRequests(), 2);
    assert.ok(
      server.posts.some((post) =>
        post.chats.some(
          (sent) => sent.id === chatId && sent.transcript?.length === messages,
        ),
      ),
      "the lost transcript is sent in full",
    );
    assert.equal(server.digests.get(chatId), messages);

    // Sent once: neither the same connection nor the next sends it again.
    server.posts.length = 0;
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, second),
      0,
    );
    assert.equal(
      await syncNativeChats(
        server.url,
        workspace,
        undefined,
        connectionChatComparison(0),
      ),
      0,
    );
    assert.equal(server.digestRequests(), 3);
    assert.equal(server.posts.length, 0);
  },
);

// Every worker reconnects at once when the server restarts: a connection
// compares with the server's digests only once its comparison is due, 1–4
// minutes in, while the chats that changed are sent at once.
test(
  "a connection compares with the server only once its comparison is due",
  { timeout: 60000 },
  async (t) => {
    const delay = connectionChatComparison().dueAt - Date.now();
    assert.ok(delay > 59_000 && delay <= 240_000, `due in ${delay}ms`);

    const server = await chatServer(t);
    const workspace = join(root, "ws-due");
    mkdirSync(workspace);
    initWorkspace(workspace);
    const changed = "55555555-5555-5555-5555-555555555551";
    const lost = "55555555-5555-5555-5555-555555555552";
    const changedPath = claudeSession(workspace, changed, "hello");
    claudeSession(workspace, lost, "hello");
    // A sync round reuses its listing of the Claude projects folder for 5 s
    // (native-chat.ts listingReuseMs); the previous test's listing does not
    // hold these two logs.
    await new Promise((settle) => setTimeout(settle, 5_100));
    assert.equal(
      await syncNativeChats(
        server.url,
        workspace,
        undefined,
        connectionChatComparison(0),
      ),
      2,
    );
    assert.equal(server.digestRequests(), 1);
    const lostId = `native_claude_${lost}`;
    const messages = server.digests.get(lostId);
    assert.ok(messages > 0, "the chat went up with its transcript");

    // The server restarts without the transcript; the worker reconnects.
    server.digests.set(lostId, 0);
    server.posts.length = 0;
    const connection = connectionChatComparison(60_000);
    reply(workspace, changedPath, changed, "later");
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, connection),
      1,
      "the changed chat is sent at once",
    );
    assert.deepEqual(
      server.posts.flatMap((post) => post.chats.map((sent) => sent.id)),
      [`native_claude_${changed}`],
    );
    assert.equal(server.digestRequests(), 1, "no comparison before it is due");
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, connection),
      0,
    );
    assert.equal(server.digestRequests(), 1);

    // Due: the next sync compares once and sends the lost transcript.
    server.posts.length = 0;
    connection.dueAt = Date.now();
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, connection),
      1,
    );
    assert.equal(server.digestRequests(), 2);
    assert.ok(
      server.posts.some((post) =>
        post.chats.some(
          (sent) => sent.id === lostId && sent.transcript?.length === messages,
        ),
      ),
      "the lost transcript is sent in full",
    );
    assert.equal(
      await syncNativeChats(server.url, workspace, undefined, connection),
      0,
    );
    assert.equal(server.digestRequests(), 2, "one comparison per connection");
  },
);
