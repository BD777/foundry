import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { installScopedDom, mockJsonFetch } from "./harness/dom.mjs";

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const buttonNamed = (name) =>
  [...document.querySelectorAll("button")].find(
    (button) =>
      button.textContent.trim() === name ||
      button.getAttribute("aria-label") === name,
  );

const privateSession = {
  id: "sess_private",
  agentId: "agent",
  workspaceId: "ws",
  provider: "claude",
  source: "chat",
  status: "completed",
  title: "Secret plan",
  private: true,
  createdByUserId: "user",
  startedAt: "2026-12-19T08:00:00Z",
  completedAt: "2026-12-19T08:01:00Z",
  events: [],
};

function surfaceFetch(pending = 0) {
  return (method, url) => {
    if (url.pathname === "/api/chat-layout")
      return { revision: 1, groups: [], positions: [] };
    if (url.pathname === "/api/workspaces/ws/session-purges")
      return { pending };
    if (url.pathname === "/api/workspaces/archive-fixture/session-purges")
      return { pending };
    return [];
  };
}

test("the new-chat composer offers Private only where the device can sandbox it, and explains it when on", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch(surfaceFetch());
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { ChatSurface } = await import("../src/features/chat/chat-surface.tsx");
  const { archiveSurfaceProps } =
    await import("./fixtures/chat-archive-surface-props.ts");
  const changes = [];
  const reason = "Private chats aren't supported on Windows.";
  const view = await dom.mount(
    createElement(
      ChatSurface,
      archiveSurfaceProps({
        privateDraft: {
          on: false,
          onChange: (on) => changes.push(on),
          disabledReason: reason,
        },
      }),
    ),
    { radix: true },
  );
  let toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.ok(toggle, "the toggle is in the composer");
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  // The disabled button's reason sits on a focusable wrapper (Button).
  assert.equal(toggle.parentElement.getAttribute("tabindex"), "0");
  assert.equal(view.container.querySelector(".fdy-chat-private-note"), null);

  await view.rerender(
    createElement(
      ChatSurface,
      archiveSurfaceProps({
        privateDraft: { on: false, onChange: (on) => changes.push(on) },
      }),
    ),
  );
  toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.disabled, false);
  // Off: the runtime's own permissions menu.
  assert.ok(view.container.querySelector(".fdy-chat-access-trigger"));
  assert.equal(view.container.querySelector(".fdy-chat-access-readonly"), null);
  await dom.act(() => toggle.click());
  assert.deepEqual(changes, [true]);

  await view.rerender(
    createElement(
      ChatSurface,
      archiveSurfaceProps({
        privateDraft: { on: true, onChange: (on) => changes.push(on) },
      }),
    ),
  );
  toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  const note = view.container.querySelector(".fdy-chat-private-note");
  assert.ok(note);
  assert.match(note.textContent, /read-only/);
  assert.match(note.textContent, /deletes it for good/);
  // On: the sandbox decides, so no "Full access" menu, one read-only label.
  assert.equal(view.container.querySelector(".fdy-chat-access-trigger"), null);
  assert.equal(
    view.container.querySelector(".fdy-chat-access-readonly")?.textContent,
    "Read-only",
  );
  await dom.act(() => toggle.click());
  assert.deepEqual(changes, [true, false]);

  await dom.act(() => dom.i18n.changeLanguage("zh-CN"));
  assert.match(
    view.container.querySelector(".fdy-chat-private-note").textContent,
    /工作区对它只读/,
  );
  await dom.act(() => dom.i18n.changeLanguage("en"));
});

test("a private new chat sends private: true once, and an ordinary one does not", async (t) => {
  const dom = await installScopedDom(t);
  const fetch = mockJsonFetch((method, url, body) =>
    method === "POST" && url.pathname === "/api/agent-sessions"
      ? {
          ...privateSession,
          id: `sess_${fetch.calls.length}`,
          status: "queued",
          private: body.private,
        }
      : [],
  );
  t.after(() => fetch.restore());
  const { useChatSend } =
    await import("../src/features/chat/composer/use-chat-send.ts");
  const agent = {
    id: "agent",
    provider: "claude",
    status: "healthy",
    profileLabel: "Claude",
  };
  let send;
  let started = 0;
  function Harness({ privateChat }) {
    ({ send } = useChatSend({
      attachments: {
        attachments: [],
        uploading: false,
        removeSent() {},
      },
      composerChoices: () => ({ agentId: agent.id, provider: agent.provider }),
      deviceOnline: true,
      emit: async () => {},
      notify: async () => {},
      outbox: { add() {}, remove() {}, accept() {} },
      privateChat,
      onPrivateChatStarted: () => started++,
      selectedAgent: agent,
      selectedChatId: "",
      sessions: [],
      threadKey: "ws:new",
      workspaceId: "ws",
    }));
    return null;
  }
  const view = await dom.mount(createElement(Harness, { privateChat: true }));
  await dom.act(async () => {
    await send("Plan the surprise");
  });
  const create = fetch.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/agent-sessions",
  );
  assert.equal(create.length, 1);
  assert.equal(create[0].body.private, true);
  assert.equal(create[0].body.source, "chat");
  assert.equal(started, 1);

  await view.rerender(createElement(Harness, { privateChat: false }));
  await dom.act(async () => {
    await send("An ordinary question");
  });
  const second = fetch.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/agent-sessions",
  )[1];
  assert.equal("private" in second.body, false);
  assert.equal(started, 1);
});

test("a private chat row shows a lock and offers Done instead of Archive", async (t) => {
  const dom = await installScopedDom(t);
  const { ChatListRow } =
    await import("../src/features/chat/list/chat-list-row.tsx");
  const chat = {
    id: "sess_private",
    title: "Secret plan",
    unread: false,
    status: "idle",
    private: true,
    foundrySessionId: "sess_private",
    onSelect() {},
    onRename: async () => {},
    onAutoRename: async () => {},
    onMarkUnread() {},
    onNotify() {},
  };
  const finished = [];
  let archived = 0;
  const view = await dom.mount(
    createElement(ChatListRow, {
      chat,
      groupMenu: { groups: [], disabled: false, onMove() {}, onNewGroup() {} },
      onArchive: () => archived++,
      onFinishPrivate: (opener) => finished.push(opener),
    }),
    { radix: true },
  );
  const lock = view.container.querySelector(".fdy-chat-row-private");
  assert.equal(lock?.getAttribute("aria-label"), "Private chat");
  const origin = view.container.querySelector(".fdy-chat-row");
  await dom.act(() =>
    origin.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }),
    ),
  );
  const items = [...document.querySelectorAll('[role="menuitem"]')].map(
    (item) => item.textContent.trim(),
  );
  assert.ok(items.includes("Done and delete…"));
  assert.equal(items.includes("Archive"), false);
  const done = [...document.querySelectorAll('[role="menuitem"]')].find(
    (item) => item.textContent.trim() === "Done and delete…",
  );
  await dom.act(async () => {
    done.click();
    await tick();
  });
  assert.equal(finished.length, 1);
  assert.equal(finished[0], origin);
  assert.equal(archived, 0);
});

test("Done asks first, says a running chat is stopped, keeps the dialog on failure, and reports a device still to clean up", async (t) => {
  const dom = await installScopedDom(t);
  let fail = true;
  const fetch = mockJsonFetch((method, url) => {
    if (method === "POST" && url.pathname === "/api/chats/sess_private/done")
      return fail
        ? new Response(JSON.stringify({ error: "Synthetic failure" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          })
        : { sessionId: "sess_private", devicePending: true };
    if (url.pathname === "/api/workspaces/ws/session-purges")
      return { pending: 1 };
    return [];
  });
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { usePrivateChatDone } =
    await import("../src/features/chat/session/private-chat-done.tsx");
  const deleted = [];
  const notices = [];
  let request;
  function Harness() {
    const done = usePrivateChatDone({
      workspaceId: "ws",
      notify: (message, tone) => notices.push({ message, tone }),
      onDeleted: async (target, result) => deleted.push({ target, result }),
    });
    request = done.request;
    return done.dialog;
  }
  await dom.mount(createElement(Harness), { radix: true });
  await dom.act(() =>
    request({
      chatId: "sess_private",
      sessionId: "sess_private",
      title: "Secret plan",
      running: true,
    }),
  );
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /Finish and delete this private chat\?/);
  assert.match(dialog.textContent, /“Secret plan”/);
  assert.match(dialog.textContent, /can't be undone/);
  assert.match(dialog.textContent, /will be stopped first/);
  assert.equal(document.activeElement, buttonNamed("Cancel"));

  await dom.act(async () => {
    buttonNamed("Delete for good").click();
    await tick();
  });
  assert.ok(document.querySelector('[role="dialog"]'), "failure keeps it open");
  assert.match(
    document.querySelector('[role="dialog"]').textContent,
    /Could not delete the private chat/,
  );
  assert.equal(deleted.length, 0);
  assert.equal(notices.length, 0);

  fail = false;
  await dom.act(async () => {
    buttonNamed("Delete for good").click();
    await tick();
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].target.chatId, "sess_private");
  assert.equal(deleted[0].result.devicePending, true);
  assert.deepEqual(notices, [
    {
      message:
        "Private chat deleted. Its files on the device will be removed when the device reconnects.",
      tone: "success",
    },
  ]);
  assert.equal(
    fetch.calls.filter((call) => call.path.endsWith("/done")).length,
    2,
  );
});

test("the open private chat's Done leaves for a new chat, drops its session and says so", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch((method, url) => {
    if (method === "POST" && url.pathname === "/api/chats/sess_private/done")
      return { sessionId: "sess_private", devicePending: false };
    if (url.pathname === "/api/chat-layout")
      return { revision: 1, groups: [], positions: [] };
    if (url.pathname === "/api/workspaces/ws/session-purges")
      return { pending: 0 };
    if (url.pathname === "/api/agent-sessions/sess_private")
      return privateSession;
    return [];
  });
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { useChatFeature } =
    await import("../src/features/chat/use-chat-feature.tsx");
  const { ToastProvider } = await import("../src/components/ui/toast.tsx");
  const events = [];
  function Harness({ selectedChatId, sessions }) {
    return useChatFeature({
      active: true,
      agents: [],
      nativeChats: [],
      deviceOnline: true,
      devices: [],
      onEvent: (event) => events.push(event),
      profiles: [],
      selectedChatId,
      sessions,
      workspaceId: "ws",
      workspace: { id: "ws", name: "ws", accessRole: "owner" },
      viewerId: "user",
    });
  }
  const view = await dom.mount(
    createElement(
      ToastProvider,
      null,
      createElement(Harness, {
        selectedChatId: "sess_private",
        sessions: [privateSession],
      }),
    ),
    { radix: true },
  );
  await dom.act(() => tick(50));
  const header = view.container.querySelector(".fdy-chat-thread-header");
  assert.match(header.textContent, /Private chat/);
  assert.equal(
    view.container.querySelector(".fdy-chat-private-toggle"),
    null,
    "an existing chat has no private toggle",
  );
  assert.equal(
    fetch.calls.filter((call) => call.path.endsWith("/chat-read-state")).length,
    0,
    "a private chat writes no shared chat-read-state",
  );
  const done = [...header.querySelectorAll("button")].find(
    (button) => button.textContent.trim() === "Done",
  );
  assert.ok(done);
  await dom.act(async () => {
    done.click();
    await tick();
  });
  await dom.act(async () => {
    buttonNamed("Delete for good").click();
    await tick(50);
  });
  const selected = events.findIndex(
    (event) => event.type === "chat.selected" && event.chatId === "",
  );
  const removed = events.findIndex(
    (event) => event.type === "sessions.deleted",
  );
  assert.ok(selected >= 0, "leaves the deleted chat for a new one");
  assert.ok(removed > selected, "drops it after leaving it");
  assert.deepEqual(events[removed], {
    type: "sessions.deleted",
    workspaceId: "ws",
    sessionIds: ["sess_private"],
  });
  assert.ok(
    events.some(
      (event) =>
        event.type === "notice.requested" &&
        event.message === "Private chat deleted" &&
        event.tone === "success",
    ),
  );
});

test("the chat list notes deleted private chats still waiting for their device", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch(surfaceFetch(2));
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { ChatSurface } = await import("../src/features/chat/chat-surface.tsx");
  const { archiveSurfaceProps } =
    await import("./fixtures/chat-archive-surface-props.ts");
  const view = await dom.mount(
    createElement(ChatSurface, archiveSurfaceProps()),
    { radix: true },
  );
  let line;
  for (let attempt = 0; attempt < 50 && !line; attempt++) {
    await dom.act(() => tick());
    line = view.container.querySelector(".fdy-chat-purges-pending");
  }
  assert.ok(line);
  assert.equal(
    line.textContent,
    "2 deleted private chats wait for their device to remove their files",
  );
  assert.ok(
    fetch.calls.some(
      (call) => call.path === "/api/workspaces/archive-fixture/session-purges",
    ),
  );
});

const macDevice = {
  id: "dev",
  label: "Mac mini",
  status: "connected",
  capabilities: ["session_purge", "private_sessions"],
  system: { hostname: "mini", os: "macOS", platformId: "macos", arch: "arm64" },
};

test("the private toggle says why a device cannot start one: Worker update, Windows, sandbox, offline", async (t) => {
  const dom = await installScopedDom(t);
  const { privateChatUnavailableReason } =
    await import("../src/features/chat/session/private-chat.ts");
  assert.equal(privateChatUnavailableReason(macDevice), undefined);
  assert.equal(
    privateChatUnavailableReason({ ...macDevice, capabilities: [] }),
    "Update Mac mini's Worker to start private chats.",
  );
  assert.equal(
    privateChatUnavailableReason({
      ...macDevice,
      capabilities: ["session_purge"],
    }),
    "Mac mini's sandbox isn't ready: private chats need macOS, or Linux with bubblewrap.",
  );
  assert.equal(
    privateChatUnavailableReason({
      ...macDevice,
      label: "PC",
      capabilities: ["session_purge"],
      system: { hostname: "pc", os: "Windows 11", arch: "x64" },
    }),
    "Private chats aren't supported on Windows.",
  );
  assert.equal(
    privateChatUnavailableReason({ ...macDevice, status: "disconnected" }),
    "Mac mini is offline: private chats start only while it's connected.",
  );
  await dom.act(() => dom.i18n.changeLanguage("zh-CN"));
  assert.equal(
    privateChatUnavailableReason({ ...macDevice, capabilities: [] }),
    "更新 Mac mini 的 Worker 后才能开始隐私对话。",
  );
  assert.equal(
    privateChatUnavailableReason({ ...macDevice, status: "reconnecting" }),
    "Mac mini 已离线：设备连接时才能开始隐私对话。",
  );
  await dom.act(() => dom.i18n.changeLanguage("en"));
});

test("a toggle already on stays on and can be turned off when its device becomes unavailable", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch(surfaceFetch());
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { ChatSurface } = await import("../src/features/chat/chat-surface.tsx");
  const { archiveSurfaceProps } =
    await import("./fixtures/chat-archive-surface-props.ts");
  const changes = [];
  const reason =
    "Mac mini is offline: private chats start only while it's connected.";
  const view = await dom.mount(
    createElement(
      ChatSurface,
      archiveSurfaceProps({
        privateDraft: {
          on: true,
          onChange: (on) => changes.push(on),
          disabledReason: reason,
        },
      }),
    ),
    { radix: true },
  );
  const toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(toggle.getAttribute("title"), reason);
  await dom.act(() => toggle.click());
  assert.deepEqual(changes, [false]);
});

function featureHarness(dom, input) {
  return async (overrides = {}) => {
    const { useChatFeature } =
      await import("../src/features/chat/use-chat-feature.tsx");
    const { ToastProvider } = await import("../src/components/ui/toast.tsx");
    function Harness(props) {
      return useChatFeature({
        active: true,
        agents: [],
        nativeChats: [],
        device: macDevice,
        deviceOnline: macDevice.status === "connected",
        devices: [macDevice],
        onEvent: () => {},
        profiles: [],
        selectedChatId: "",
        sessions: [],
        workspaceId: "ws",
        workspace: {
          id: "ws",
          name: "ws",
          accessRole: "owner",
          deviceId: "dev",
        },
        viewerId: "user",
        ...input,
        ...props,
      });
    }
    return dom.mount(
      createElement(ToastProvider, null, createElement(Harness, overrides)),
      { radix: true },
    );
  };
}

test("New chat turns the private toggle off; an offline device disables it; an Assistant workspace has none", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch((method, url) => {
    if (url.pathname === "/api/chat-layout")
      return { revision: 1, groups: [], positions: [] };
    if (url.pathname === "/api/workspaces/ws/session-purges")
      return { pending: 0 };
    if (url.pathname.endsWith("/external-connection-setups"))
      return { offers: [] };
    return [];
  });
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();

  const view = await featureHarness(dom, {})();
  await dom.act(() => tick(50));
  let toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.disabled, false);
  await dom.act(() => toggle.click());
  toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  await dom.act(async () => {
    buttonNamed("New chat").click();
    await tick();
  });
  toggle = view.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  await view.unmount();

  const offline = { ...macDevice, status: "disconnected" };
  const offlineView = await featureHarness(dom, {
    device: offline,
    deviceOnline: false,
    devices: [offline],
  })();
  await dom.act(() => tick(50));
  toggle = offlineView.container.querySelector(".fdy-chat-private-toggle");
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  await offlineView.unmount();

  const assistantView = await featureHarness(dom, {
    workspace: {
      id: "ws",
      name: "Assistant",
      accessRole: "owner",
      deviceId: "dev",
      kind: "personal_agent",
    },
  })();
  await dom.act(() => tick(50));
  assert.equal(
    assistantView.container.querySelector(".fdy-chat-private-toggle"),
    null,
  );
});

test("Done on a chat the server no longer has ends like a delete", async (t) => {
  const dom = await installScopedDom(t);
  const fetch = mockJsonFetch((method, url) =>
    method === "POST" && url.pathname === "/api/chats/sess_private/done"
      ? new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      : [],
  );
  t.after(() => fetch.restore());
  const { usePrivateChatDone } =
    await import("../src/features/chat/session/private-chat-done.tsx");
  const deleted = [];
  const notices = [];
  let request;
  function Harness() {
    const done = usePrivateChatDone({
      workspaceId: "ws",
      notify: (message, tone) => notices.push({ message, tone }),
      onDeleted: async (target, result) => deleted.push({ target, result }),
    });
    request = done.request;
    return done.dialog;
  }
  await dom.mount(createElement(Harness), { radix: true });
  await dom.act(() =>
    request({
      chatId: "sess_private",
      sessionId: "sess_private",
      title: "Secret plan",
      running: false,
    }),
  );
  await dom.act(async () => {
    buttonNamed("Delete for good").click();
    await tick();
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.deepEqual(deleted, [
    {
      target: {
        chatId: "sess_private",
        sessionId: "sess_private",
        title: "Secret plan",
        running: false,
      },
      result: { sessionId: "sess_private", devicePending: false },
    },
  ]);
  assert.deepEqual(notices, [
    { message: "Private chat deleted", tone: "success" },
  ]);
});

test("a refused pending-purge read counts as none instead of failing, other failures still fail", async (t) => {
  await installScopedDom(t);
  let status = 403;
  const fetch = mockJsonFetch(
    () =>
      new Response(JSON.stringify({ error: "forbidden" }), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  t.after(() => fetch.restore());
  const { sessionPurges } = await import("../src/live/index.ts");
  const signal = new AbortController().signal;
  assert.deepEqual(await sessionPurges.read({ workspaceId: "ws" }, signal), {
    pending: 0,
  });
  status = 500;
  await assert.rejects(sessionPurges.read({ workspaceId: "wsx" }, signal));
});

test("a private chat's menu offers no group, and it cannot be dragged into one", async (t) => {
  const dom = await installScopedDom(t, { stubEventSource: true });
  const fetch = mockJsonFetch((method, url, body) => {
    if (url.pathname === "/api/chat-layout" && method === "POST")
      return body.layout;
    if (url.pathname === "/api/chat-layout")
      return { revision: 1, groups: [{ id: "g", name: "G" }], positions: [] };
    if (url.pathname.endsWith("/session-purges")) return { pending: 0 };
    return [];
  });
  t.after(() => fetch.restore());
  (await import("../src/live/index.ts")).liveStore.clear();
  const { ChatSurface } = await import("../src/features/chat/chat-surface.tsx");
  const { archiveSurfaceProps } =
    await import("./fixtures/chat-archive-surface-props.ts");
  const row = (id, title, extra = {}) => ({
    id,
    title,
    unread: false,
    status: "idle",
    foundrySessionId: id,
    onSelect() {},
    onRename: async () => {},
    onAutoRename: async () => {},
    onMarkUnread() {},
    onNotify() {},
    ...extra,
  });
  const view = await dom.mount(
    createElement(
      ChatSurface,
      archiveSurfaceProps({
        // Its own workspace: the layout other tests read stays cached.
        workspaceId: "drag-fixture",
        chats: [
          row("sess_private", "Secret plan", { private: true }),
          row("sess_plain", "Plain chat"),
        ],
        onFinishPrivateChat() {},
      }),
    ),
    { radix: true },
  );
  // The layout is read once the stream opens; a stubbed one never does, so
  // the read waits out foundryStreamOpenWaitMs (1.5 s).
  let header;
  for (let attempt = 0; attempt < 150 && !header; attempt++) {
    await dom.act(() => tick());
    header = view.container.querySelector(
      '.fdy-chat-group-header[data-group-id="g"]',
    );
  }
  assert.ok(header, "the group shows");

  // The menu: "Move to group" is there, disabled, with why; no submenu.
  const privateRow = view.container.querySelector(
    '[data-chat-id="sess_private"] .fdy-chat-row',
  );
  await dom.act(() =>
    privateRow.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }),
    ),
  );
  const move = [...document.querySelectorAll('[role="menuitem"]')].find(
    (item) => item.textContent.includes("Move to"),
  );
  assert.ok(move);
  assert.equal(move.getAttribute("aria-disabled"), "true");
  assert.equal(move.getAttribute("aria-haspopup"), null);
  assert.match(move.textContent, /Private chats stay out of groups/);
  await dom.act(() =>
    document.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );

  // Drag: the rows and the group header stacked 30px apart.
  const slots = [...view.container.querySelectorAll("[data-chat-drop]")].filter(
    (element) => !element.querySelector("[data-chat-drop]"),
  );
  slots.forEach((element, index) => {
    element.getBoundingClientRect = () => ({
      top: index * 30,
      bottom: index * 30 + 30,
      height: 30,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: index * 30,
    });
  });
  const headerTop = slots.indexOf(header) * 30;
  assert.ok(headerTop >= 0);
  const dragEvent = (type, transfer, clientY = 0) => {
    const event = new dom.window.Event(type, {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    Object.defineProperty(event, "clientY", { value: clientY });
    return event;
  };
  const transfer = () => {
    const data = {};
    return {
      types: [],
      effectAllowed: "none",
      dropEffect: "none",
      setData(type, value) {
        data[type] = value;
        this.types.push(type);
      },
      getData: (type) => data[type] ?? "",
    };
  };
  const dragOntoGroup = async (chatId) => {
    const source = view.container.querySelector(`[data-chat-id="${chatId}"]`);
    const carried = transfer();
    await dom.act(() => source.dispatchEvent(dragEvent("dragstart", carried)));
    const over = dragEvent("dragover", carried, headerTop + 10);
    await dom.act(() => header.dispatchEvent(over));
    const accepted = over.defaultPrevented;
    await dom.act(async () => {
      header.dispatchEvent(dragEvent("drop", carried, headerTop + 10));
      source.dispatchEvent(dragEvent("dragend", carried));
      await tick(50);
    });
    return accepted;
  };
  const saves = () =>
    fetch.calls.filter(
      (call) => call.method === "POST" && call.path === "/api/chat-layout",
    ).length;
  assert.equal(await dragOntoGroup("sess_private"), false);
  await dom.act(() => tick(400));
  assert.equal(saves(), 0, "the private chat stays out of the group");
  assert.equal(await dragOntoGroup("sess_plain"), true);
  await dom.act(() => tick(400));
  assert.equal(saves(), 1, "an ordinary chat moves into it");
});
