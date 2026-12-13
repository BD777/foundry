import test from "node:test";
import assert from "node:assert/strict";
import {
  archivedChatCount,
  archivedChats,
  sessionLink,
  sessionWork,
  unreadWorkspaceChats,
} from "../src/live/resources/chats.ts";
import { assistantInbox } from "../src/live/resources/personal-agent.ts";

const params = { workspaceId: "ws_1" };

test("an archive a device's chat sync changed reads the archive, its count and the links into it", () => {
  const archive = {
    workspaceId: "ws_1",
    resources: ["agentSessions", "chats"],
  };
  for (const resource of [archivedChatCount, archivedChats]) {
    const changed = resource.changedBy.foundry_data_changed;
    assert.equal(changed(archive, params), "read", resource.name);
    assert.equal(
      changed({ workspaceId: "ws_1", resources: ["chats"] }, params),
      undefined,
    );
    assert.equal(
      changed({ ...archive, workspaceId: "ws_2" }, params),
      undefined,
    );
    assert.equal(
      resource.changedBy.chats_changed(
        { workspaceId: "ws_1", chats: [{ id: "c" }], removed: [] },
        params,
      ),
      undefined,
      "a chat that grows is no archive change",
    );
    assert.equal(
      resource.changedBy.chats_changed(
        { workspaceId: "ws_1", chats: [], removed: ["c"] },
        params,
      ),
      "read",
    );
  }
  const link = sessionLink.changedBy.foundry_data_changed;
  const held = { id: "sess_1", workspaceId: "ws_1", title: "" };
  assert.equal(link(archive, { id: "sess_1" }, held), "read");
  assert.equal(
    link({ ...archive, workspaceId: "ws_2" }, { id: "sess_1" }, held),
    undefined,
  );
  assert.equal(link(archive, { id: "sess_1" }, null), undefined);
  assert.equal(link(archive, { id: "sess_1" }, undefined), undefined);
});

test("new input of a listed unread chat, or of one on a later page, reads the unread chats", () => {
  const unread = {
    sessions: [{ id: "sess_1" }],
    total: 1,
  };
  for (const type of [
    "agent_session_created",
    "agent_session_started",
    "agent_session_resumed",
  ]) {
    const changed = unreadWorkspaceChats.changedBy[type];
    assert.equal(changed({ id: "sess_1" }, undefined, unread), "read", type);
    assert.equal(changed({ id: "sess_2" }, undefined, unread), undefined, type);
    assert.equal(
      changed({ id: "sess_2" }, undefined, { ...unread, nextCursor: "c" }),
      "read",
      type,
    );
    assert.equal(changed({ id: "sess_2" }, undefined, undefined), "read", type);
  }
});

test("a failed read recovers on the interval its old poll had", () => {
  assert.equal(sessionWork.fallback.failedPollMs, 3_000);
  assert.equal(archivedChats.fallback.failedPollMs, 15_000);
  assert.equal(archivedChatCount.fallback.failedPollMs, 15_000);
  assert.equal(unreadWorkspaceChats.fallback.failedPollMs, 20_000);
  assert.equal(sessionLink.fallback.failedPollMs, 15_000);
  assert.equal(assistantInbox.fallback.failedPollMs, 5_000);
});
