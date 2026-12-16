import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window } = await setupDom({
  url: "https://foundry.example/assistant?workspace=ws_project",
});
let streamSource;
globalThis.EventSource = class {
  constructor() {
    streamSource = this;
  }
  addEventListener() {}
  close() {}
};
/** The stream opens: reads waiting on it (a conversation's) start. */
const openStream = () => act(async () => streamSource?.onopen?.());
// The diff worker, run in-process: happy-dom has no Worker.
const { createFileDiff } =
  await import("../src/components/ui/file-diff-engine.ts");
globalThis.Worker = class {
  postMessage({ before, after }) {
    setTimeout(() => this.onmessage?.({ data: createFileDiff(before, after) }));
  }
  terminate() {}
};

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const minute = 60_000;

const settings = {
  assistantName: "",
  language: "",
  timezone: "Europe/London",
  speakingStyle: "auto",
  verbosity: "concise",
  extraInstructions: "",
  responsibility: "",
  policy: {
    create_workspace: "auto",
    register_folder: "ask",
    rename_workspace: "auto",
    add_skill: "auto",
    remove_skill_created: "auto",
    remove_skill: "ask",
    bind_connector: "ask",
    unbind_connector: "ask",
    archive_workspace: "ask",
    restore_workspace: "auto",
  },
  devices: [{ deviceId: "dev_mac", allowWork: true, allowCreate: true }],
  preferredDeviceId: "",
  assistantProfileId: "",
  assistantModel: "",
  delegateModel: "device_default",
  homePage: true,
  simpleInterface: false,
  feishuDirectChat: true,
  feishuAppId: "",
  dailyDigest: false,
  dailyDigestTime: "09:00",
  activeHoursStart: "09:00",
  activeHoursEnd: "22:00",
  urgentAnytime: true,
  limits: {
    stuckAfterMinutes: 240,
  },
};
const agent = {
  userId: "usr_1",
  workspaceId: "ws_pa",
  homeDeviceId: "dev_mac",
  state: "active",
  settings,
  promptVersion: "1",
  createdAt: iso(-60 * minute),
  updatedAt: iso(-60 * minute),
};
const devices = [
  { id: "dev_mac", label: "MacBook", status: "connected", owned: true },
];
const agentProfiles = [
  {
    id: "prof_claude",
    deviceId: "dev_mac",
    runtime: "claude",
    label: "Claude login",
    status: "healthy",
    configScope: "user",
    connectionType: "local_login",
  },
];
const assistantSession = {
  id: "sess_pa",
  workspaceId: "ws_pa",
  agentId: "agent_1",
  deviceId: "dev_mac",
  provider: "claude",
  role: "personal_agent",
  status: "completed",
  title: "Family budget",
  prompt: "make a budget page",
  startedAt: iso(-20 * minute),
  lastActivityAt: iso(-10 * minute),
  createdLabel: "",
  updatedLabel: "",
  input: { id: "in_1" },
  events: [
    {
      id: "evt_in_1",
      sessionId: "sess_pa",
      at: iso(-20 * minute),
      label: "User message",
      detail: "help me make a small web page to track family spending",
      level: "info",
      message: {
        id: "in_1",
        kind: "user",
        text: "help me make a small web page to track family spending",
      },
    },
    {
      id: "evt_tool",
      sessionId: "sess_pa",
      at: iso(-19 * minute),
      label: "Tool call",
      detail: "create_workspace",
      level: "info",
      message: { id: "tool_1", kind: "tool", text: "create_workspace" },
    },
    {
      id: "evt_sess_pa_in_1_response_stream",
      sessionId: "sess_pa",
      at: iso(-18 * minute),
      label: "Response stream",
      detail: "Good idea — I've started building it in “Family budget”.",
      level: "info",
    },
  ],
};
const proposal = {
  id: "prop_1",
  sessionId: "sess_pa",
  kind: "archive_workspace",
  workspaceId: "ws_blog",
  spec: {},
  summary: "Put “Old blog” away? Everything in it is kept.",
  status: "pending",
  createdAt: iso(-15 * minute),
  expiresAt: iso(24 * 60 * minute),
};
const task = {
  id: "task_1",
  conversationSessionId: "sess_pa",
  sessionId: "sess_helper",
  workspaceId: "ws_budget",
  title: "Build the family budget page",
  status: "running",
  readOnly: false,
  createdAt: iso(-17 * minute),
  updatedAt: iso(-5 * minute),
};

// A conversation from before the assistant moved to another computer.
const formerSession = {
  ...assistantSession,
  id: "sess_old",
  threadId: "sess_old",
  workspaceId: "ws_old",
  startedAt: iso(-6 * minute),
  lastActivityAt: iso(-5 * minute),
  input: { id: "in_old", prompt: "what's on my list?", at: iso(-6 * minute) },
  events: [
    {
      id: "evt_in_old",
      sessionId: "sess_old",
      at: iso(-6 * minute),
      label: "User message",
      detail: "",
      level: "info",
      message: { id: "in_old", kind: "user", text: "what's on my list?" },
    },
  ],
};

let overview;
let calls = [];
let tasks = [task];
let assistantSummaries = [];
let maintenanceJobs = [];
let maintenancePreviewReplies = {};
let externalAccounts = { providers: [], apps: [], accounts: [] };
let connectorAccounts = [
  {
    id: "acct_feishu",
    kind: "feishu",
    label: "Work Feishu",
    holding: "server_held",
    status: "ready",
    level: "write",
    enabled: true,
  },
  {
    id: "dev_mac:aws",
    kind: "aws",
    label: "AWS CLI",
    holding: "device_held",
    deviceId: "dev_mac",
    deviceName: "MacBook",
    status: "ready",
    level: "write",
    enabled: true,
  },
];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), "https://foundry.example");
  const method = (init.method ?? "GET").toUpperCase();
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, search: url.search, body });
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const route = `${method} ${url.pathname}`;
  switch (route) {
    case "GET /api/agent-profiles":
      return json(agentProfiles);
    case "GET /api/personal-agent":
      return json(overview);
    case "GET /api/personal-agent/knowledge/vaults":
      return json(knowledgeVaults);
    case "GET /api/personal-agent/knowledge/publications":
    case "GET /api/personal-agent/knowledge/migrations":
    case "GET /api/personal-agent/knowledge/replica-cleanup":
    case "GET /api/personal-agent/operations":
    case "GET /api/personal-agent/runs":
    case "GET /api/personal-agent/run-controls":
    case "GET /api/personal-agent/knowledge/mutations":
    case "GET /api/personal-agent/memory":
    case "GET /api/personal-agent/knowledge/vaults/vault_test/entries":
      return json([]);
    case "GET /api/personal-agent/maintenance":
      return json(maintenanceJobs);
    case "GET /api/workspaces/ws_project/upkeep":
      return json({ jobs: maintenanceJobs, patches: [] });
    case "POST /api/workspaces/ws_project/upkeep/job_patch/patch":
      return json(maintenancePreviewReplies[body.index]);
    case "GET /api/personal-agent/memory/sorting":
      return json({ moves: [], suggestions: [] });
    case "GET /api/personal-agent/memory/layers":
      return json({
        assistantId: agent.id,
        layers: [
          { scope: "person", entries: [] },
          { scope: "assistant", entries: [] },
        ],
        legacyUncopied: 0,
      });
    case "GET /api/personal-agent/home-thread":
      // The server reads the home from the assistant's projects, the one it
      // moved from too.
      return json({
        sessions: overview.agent?.formerWorkspaceIds?.includes("ws_old")
          ? [formerSession, { ...assistantSession, events: [] }]
          : [{ ...assistantSession, events: [] }],
        earlier: [],
      });
    case "GET /api/personal-agent/channels":
      return json({ channels: [] });
    case "GET /api/personal-agent/inbox":
      return json([]);
    case "POST /api/personal-agent/inbox":
      return json(
        {
          id: "inbox_1",
          rootId: "inbox_1",
          messageId: body.messageId,
          text: body.text,
          channel: "web",
          status: "pending",
          revision: 1,
          inputId: "input_saved",
          createdAt: iso(0),
          updatedAt: iso(0),
        },
        202,
      );
    case "POST /api/personal-agent/knowledge/vaults":
      knowledgeVaults = [
        {
          id: "vault_test",
          kind: body.kind,
          deviceId: body.deviceId,
          workspaceId: body.workspaceId || "ws_memory",
          rootPath: body.rootPath,
          epoch: 1,
          revision: 1,
          state: "waiting",
          reason: "memory_device_offline",
          createdAt: iso(0),
          updatedAt: iso(0),
        },
      ];
      return json(knowledgeVaults[0], 202);
    case "POST /api/personal-agent":
      overview = { agent, homeDeviceOnline: true };
      return json(agent, 201);
    case "GET /api/personal-agent/proposals":
      return json([proposal]);
    case "GET /api/personal-agent/tasks":
      return json(tasks);
    case "GET /api/personal-agent/items":
      return json({ items: [], total: 0, offset: 0 });
    case "POST /api/personal-agent/proposals/prop_1/accept":
      return json({ ...proposal, status: "accepted" });
    case "POST /api/personal-agent/stop":
      return json({
        agent: { ...agent, state: "stopped" },
        stopped: 1,
        reply: "New work paused; 1 execution stop requested.",
      });
    case "GET /api/agent-sessions/sess_old":
      return json(formerSession);
    case "GET /api/agent-sessions/sess_pa":
      return json(assistantSession);
    case "POST /api/agent-sessions/sess_pa/messages":
      return json({ ...assistantSession, status: "running" });
    case "POST /api/agent-sessions":
      return json({ ...assistantSession, id: "sess_new" }, 201);
    case "GET /api/profiles":
      return json([]);
    case "GET /api/model-preference":
      return json({
        preference: "Pick a model with enough context for large reviews.",
      });
    case "PUT /api/model-preference":
      return json(body);
    case "PUT /api/personal-agent/settings":
      return json({ ...agent, settings: body });
    case "POST /api/personal-agent/timezone":
      return json({
        ...overview.agent,
        settings: {
          ...overview.agent.settings,
          timezone: overview.agent.settings.timezone || body.timezone,
        },
      });
    case "POST /api/personal-agent/home":
      return body.deviceId === "dev_pc"
        ? json({ ...agent, homeDeviceId: "dev_pc" })
        : json({ error: "That computer is offline." }, 409);
    case "GET /api/external-accounts":
      return json(externalAccounts);
    case "GET /api/assistants":
      return json({ assistants: assistantSummaries });
    case "GET /api/personal-agent/actions":
      return json(actions);
    case "GET /api/personal-agent/connectors":
      return json({ connectors: connectorAccounts });
    case "PUT /api/personal-agent/connectors": {
      const levels = new Map(
        body.levels.map((entry) => [entry.accountId, entry.level]),
      );
      connectorAccounts = connectorAccounts.map((connector) => {
        const level = levels.get(connector.id) ?? "write";
        return { ...connector, level, enabled: level !== "off" };
      });
      return json({ connectors: connectorAccounts });
    }
  }
  throw new Error(`unexpected ${route}`);
};

let actions = [];
let knowledgeVaults = [];

const { createRoot } = await import("react-dom/client");
const { VirtuosoMockContext } = await import("react-virtuoso");
const { i18n } = await import("../src/i18n/index.ts");
const { liveStore } = await import("../src/live/index.ts");
await i18n.changeLanguage("en");
const { AssistantHome, AssistantSettings } =
  await import("../src/features/personal-agent/index.ts");
const { WorkspaceUpkeep } =
  await import("../src/features/workspaces/workspace-upkeep.tsx");
const model = await import("../src/features/personal-agent/assistant-model.ts");
const { ProposalCard } =
  await import("../src/features/personal-agent/proposal-card.tsx");
const { FeishuChatsPanel } =
  await import("../src/features/channels/feishu-chats-panel.tsx");
const { clearAssistantThreads } =
  await import("../src/features/personal-agent/assistant-threads.ts");

async function settle() {
  for (let index = 0; index < 4; index += 1)
    await act(async () => new Promise((done) => setTimeout(done, 0)));
}

async function render(component, props) {
  // Each view starts without what the one before it read.
  liveStore.clear();
  clearAssistantThreads();
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 800, itemHeight: 100 } },
        createElement(component, props),
      ),
    ),
  );
  await settle();
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function button(container, text) {
  const found = [...container.querySelectorAll("button")].find(
    (node) => node.textContent.trim() === text,
  );
  assert.ok(found, `no button "${text}"`);
  return found;
}

async function type(container, text) {
  const textarea = container.querySelector("textarea");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(textarea, text);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await act(async () => container.querySelector('[aria-label="Send"]').click());
  await settle();
}

test("the fixed words are handled before the model, whole message only", () => {
  assert.equal(model.channelCommand(" 停 "), "stop");
  assert.equal(model.channelCommand("STOP"), "stop");
  assert.equal(model.channelCommand("继续"), "resume");
  assert.equal(model.channelCommand("好的"), "accept");
  assert.equal(model.channelCommand("算了"), "decline");
  // The cards' button labels, and trailing punctuation as the server ignores it.
  assert.equal(model.channelCommand("不用了"), "decline");
  assert.equal(model.channelCommand("No thanks"), "decline");
  assert.equal(model.channelCommand("停！"), "stop");
  assert.equal(model.channelCommand("好的。"), "accept");
  assert.equal(model.channelCommand("stop the build"), undefined);
});

test("the fixed words act at once, never queued behind a reply", () => {
  const waiting = [
    { id: "p1", status: "pending", createdAt: "2026-10-15T00:00:00Z" },
  ];
  assert.equal(model.answeredWithoutModel("stop", false, []), true);
  assert.equal(model.answeredWithoutModel("停！", false, []), true);
  assert.equal(model.answeredWithoutModel("继续", true, []), true);
  // Not stopped: "continue" is an ordinary message for the assistant.
  assert.equal(model.answeredWithoutModel("继续", false, []), false);
  assert.equal(model.answeredWithoutModel("好的", false, waiting), true);
  assert.equal(model.answeredWithoutModel("好的", false, []), false);
  assert.equal(model.answeredWithoutModel("stop the build", false, []), false);
});

test("presets match §4 and loosening is detected per action", () => {
  assert.equal(model.matchingPreset(settings.policy), "default");
  const handsOff = model.presetPolicy("hands_off");
  assert.equal(handsOff.bind_connector, "ask");
  assert.equal(handsOff.archive_workspace, "auto");
  assert.equal(model.defaultPolicy.archive_session, "auto");
  assert.equal(handsOff.archive_session, "auto");
  assert.equal(model.presetPolicy("cautious").archive_session, "ask");
  assert.equal(
    model.matchingPreset(model.presetPolicy("cautious")),
    "cautious",
  );
  assert.deepEqual(
    model.loosenedActions(settings.policy, {
      ...settings.policy,
      archive_workspace: "auto",
      rename_workspace: "ask",
    }),
    ["archive_workspace"],
  );
});

test("settings problems name the field", () => {
  assert.deepEqual(model.settingsProblems(settings), []);
  const problems = model.settingsProblems({
    ...settings,
    dailyDigestTime: "9",
    limits: { ...settings.limits, stuckAfterMinutes: 0 },
  });
  assert.deepEqual(problems, [
    { kind: "time", field: "dailyDigestTime" },
    { kind: "limit", key: "stuckAfterMinutes", min: 1 },
  ]);
  assert.deepEqual(
    model.settingsProblems({
      ...settings,
      executionModels: {
        providerId: "",
        runtime: "",
        model: "",
        workerGroupId: "",
        alternatives: [],
      },
    }),
    [],
  );
});

test("what an assistant is in charge of counts as the Server checks it", () => {
  const { responsibilityLength, responsibilityMaxChars } = model;
  // Trimmed, and one count per character: Chinese and an emoji alike.
  assert.equal(responsibilityLength("  家里的事  "), 4);
  assert.equal(responsibilityLength("家里🏠"), 3);
  const atLimit = "家".repeat(responsibilityMaxChars - 1) + "🏠";
  assert.equal(atLimit.length, responsibilityMaxChars + 1);
  assert.deepEqual(
    model.settingsProblems({ ...settings, responsibility: ` ${atLimit} ` }),
    [],
  );
  assert.deepEqual(
    model.settingsProblems({ ...settings, responsibility: atLimit + "家" }),
    [{ kind: "responsibility" }],
  );
});

test("the conversation shows what was said, not the steps", () => {
  const lines = model.assistantLines([assistantSession]);
  assert.deepEqual(
    lines.map((line) => [line.role, line.text]),
    [
      ["person", "help me make a small web page to track family spending"],
      ["assistant", "Good idea — I've started building it in “Family budget”."],
    ],
  );
  const placed = model.placeProposals(lines, [proposal]);
  assert.ok("proposal" in placed[2]);
});

test("a turn that ended without an answer says so, with its reason", () => {
  // The person's message and a tool ran; no answer was written.
  const unanswered = {
    ...assistantSession,
    events: assistantSession.events.slice(0, 2),
  };
  const canceled = model
    .assistantLines([
      {
        ...unanswered,
        status: "canceled",
        error: "Stopped: observed_token_budget",
        completedAt: iso(-10 * minute),
      },
    ])
    .at(-1);
  assert.deepEqual(canceled.ended, {
    status: "canceled",
    reason: "Stopped: observed_token_budget",
    inputId: "in_1",
  });
  assert.equal(canceled.text, "");

  // A turn that answered before it was stopped needs no line.
  const answered = model.assistantLines([
    { ...assistantSession, status: "canceled", error: "Canceled by user" },
  ]);
  assert.equal(answered.at(-1).ended, undefined);

  const failed = model
    .assistantLines([
      { ...unanswered, status: "failed", error: "The model refused." },
    ])
    .at(-1);
  assert.deepEqual(failed.ended, {
    status: "failed",
    reason: "The model refused.",
    inputId: "in_1",
  });
});

test("connector writes stay out of the home conversation", () => {
  const write = {
    ...proposal,
    id: "pap_write",
    kind: "connector_write",
    summary:
      "The assistant wants to make this openlark change: POST /api/connectors/extensions/openlark/gateway/documents/drive/items.",
  };
  assert.deepEqual(
    model.conversationProposals([proposal, write]).map((item) => item.id),
    ["prop_1"],
  );
});

test("server notices keep their source; a missed input still shows before its answer", () => {
  const session = {
    ...assistantSession,
    input: {
      id: "in_2",
      prompt: "what can you help with?",
      at: iso(-9 * minute),
    },
    events: [
      ...assistantSession.events,
      {
        id: "evt_notice",
        sessionId: "sess_pa",
        at: iso(-9.5 * minute),
        label: "User message",
        detail: "",
        level: "info",
        message: {
          id: "in_notice",
          kind: "user",
          text: '[Foundry] The person accepted and it is done.\n{"status": "applied"}',
        },
      },
      {
        id: "evt_sess_pa_in_2_response_stream",
        sessionId: "sess_pa",
        at: iso(-8 * minute),
        label: "Response stream",
        detail: "Anything you want done.",
        level: "info",
      },
    ],
  };
  // The legacy marker is projected as a structured notice. The renderer
  // can show a localized label without showing the fact text.
  const lines = model.assistantLines([session]);
  assert.deepEqual(
    lines.map((line) => [line.role, line.text]),
    [
      ["person", "help me make a small web page to track family spending"],
      ["assistant", "Good idea — I've started building it in “Family budget”."],
      [
        "person",
        '[Foundry] The person accepted and it is done.\n{"status": "applied"}',
      ],
      ["person", "what can you help with?"],
      ["assistant", "Anything you want done."],
    ],
  );
  const notice = lines.find((line) => line.text.startsWith("[Foundry]"));
  assert.deepEqual(notice.inputSource, { kind: "foundry_notice" });
});

test("a structured source travels with the assistant's turn", () => {
  const session = {
    ...assistantSession,
    events: [
      ...assistantSession.events,
      {
        id: "evt_report",
        sessionId: "sess_pa",
        at: iso(-1 * minute),
        label: "User message",
        detail: "Foundry report: done",
        level: "info",
        metadata: {
          inputSource: {
            kind: "child_report",
            sessionId: "sess_helper",
            title: "dev8",
            status: "completed",
            response: "The page is deployed.",
          },
        },
        message: {
          id: "in_report",
          kind: "user",
          text: "Foundry report: done",
        },
      },
    ],
  };
  const report = model
    .assistantLines([session])
    .find((line) => line.inputSource?.kind === "child_report");
  assert.equal(report.inputSource.title, "dev8");
  assert.equal(report.inputSource.response, "The page is deployed.");
});

test("a quiet conversation starts a new session; the home computer picks the runtime", () => {
  assert.equal(model.continuedSession([assistantSession])?.id, "sess_pa");
  assert.equal(
    model.continuedSession([assistantSession], now + 3 * 60 * minute),
    undefined,
  );
  assert.deepEqual(model.assistantRuntime(agentProfiles, "dev_mac", settings), {
    provider: "claude",
    profileId: "prof_claude",
  });
  assert.equal(
    model.assistantRuntime(agentProfiles, "dev_other", settings),
    undefined,
  );
});

test("the assistant admits an Antigravity subscription as a first-class runtime", () => {
  const profiles = [
    {
      id: "agy-work",
      deviceId: "studio",
      runtime: "antigravity",
      status: "healthy",
    },
  ];
  assert.deepEqual(model.assistantRuntime(profiles, "studio", {}), {
    provider: "antigravity",
    profileId: "agy-work",
  });
  assert.deepEqual(
    model.assistantRuntime(profiles, "studio", {
      assistantProfileId: "agy-work",
    }),
    {
      provider: "antigravity",
      profileId: "agy-work",
    },
  );
});

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

test("an assistant without a time zone gets the browser's, once; a set one stays", async () => {
  overview = {
    agent: { ...agent, settings: { ...agent.settings, timezone: "" } },
    homeDeviceOnline: true,
  };
  calls = [];
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [],
    onEvent: () => {},
  });
  const fills = () =>
    calls.filter((call) => call.path === "/api/personal-agent/timezone");
  assert.deepEqual(
    fills().map((call) => call.body),
    [{ timezone: browserZone }],
  );
  await page.unmount();

  overview = {
    agent: {
      ...agent,
      settings: { ...agent.settings, timezone: "Asia/Tokyo" },
    },
    homeDeviceOnline: true,
  };
  calls = [];
  const settingsPage = await render(AssistantSettings, {
    section: "style",
    onSectionChange: () => {},
    agentProfiles,
    devices,
    onEvent: () => {},
  });
  assert.equal(fills().length, 0, JSON.stringify(calls));
  assert.equal(
    settingsPage.container.querySelector("#fdy-pa-timezone").value,
    "Asia/Tokyo",
  );
  await settingsPage.unmount();
  overview = { agent, homeDeviceOnline: true };
});

test("first visit offers a one-tap setup on the suggested computer", async () => {
  overview = { homeDeviceOnline: false, suggestedHomeDeviceId: "dev_mac" };
  calls = [];
  const events = [];
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [],
    onEvent: (event) => events.push(event),
  });
  assert.match(page.container.textContent, /Give your assistant a home/);
  await act(async () => button(page.container, "Set up on MacBook").click());
  await settle();
  const setup = calls.find((call) => call.method === "POST");
  assert.deepEqual(setup, {
    method: "POST",
    path: "/api/personal-agent",
    search: "",
    body: { deviceId: "dev_mac", timezone: browserZone },
  });
  assert.ok(page.container.querySelector(".fdy-pa-home-conversation"));
  await page.unmount();
});

test("first visit never picks a shared computer; the person may still choose it", async () => {
  overview = { homeDeviceOnline: false };
  calls = [];
  const shared = {
    ...devices[0],
    sharesSystemAccountWith: [
      { deviceId: "dev_ann", deviceLabel: "Ann's Mac", ownerName: "Ann" },
    ],
  };
  const page = await render(AssistantHome, {
    agentProfiles,
    devices: [shared],
    workspaces: [],
    onEvent: () => {},
  });
  assert.match(page.container.textContent, /so none is picked for you/);
  assert.equal(button(page.container, "Set up").disabled, true);
  assert.ok(page.container.querySelector('[aria-label="Computer"]'));
  assert.equal(
    calls.filter((call) => call.method === "POST").length,
    0,
    JSON.stringify(calls),
  );
  await page.unmount();
});

test("home: plain words, proposal cards, what it's doing, stop before the model", async () => {
  overview = { agent, homeDeviceOnline: true };
  calls = [];
  const events = [];
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [{ id: "ws_budget", name: "Family budget" }],
    onEvent: (event) => events.push(event),
  });
  await openStream();
  await settle();
  // The transcript itself is virtualized (not laid out here); its lines
  // and cards are the projection's, tested above and below.
  const text = page.container.textContent;
  assert.match(text, /Assistant/);
  assert.match(text, /Build the family budget page/);
  assert.match(text, /In “Family budget”/);
  assert.doesNotMatch(text, /\b(workspace|device|session)s?\b/i);
  // The person's 「事项」 is read beside it: the open ones, and those that
  // finished and not yet archived (today's fold and unread completions).
  assert.match(text, /Items/);
  const openRead = calls.find(
    (call) =>
      call.path === "/api/personal-agent/items" &&
      new URLSearchParams(call.search).get("view") === "open",
  );
  assert.ok(openRead, JSON.stringify(calls));
  const todayRead = calls.find(
    (call) =>
      call.path === "/api/personal-agent/items" &&
      new URLSearchParams(call.search).get("view") === "finished",
  );
  assert.ok(todayRead, JSON.stringify(calls));
  assert.equal(new URLSearchParams(todayRead.search).has("from"), false);
  // Reading the assistant never asks for, or changes, the shown project:
  // its conversation is one windowed read.
  assert.ok(
    calls.every((call) => call.path.startsWith("/api/personal-agent")),
    JSON.stringify(calls),
  );
  assert.deepEqual(
    calls
      .filter((call) => call.path === "/api/personal-agent/home-thread")
      .map((call) => call.search),
    ["?eventsLimit=200"],
  );

  // A bare "ok" answers the waiting proposal, without the model.
  calls = [];
  await type(page.container, "ok");
  assert.deepEqual(
    calls.filter((call) => call.method === "POST").map((call) => call.path),
    ["/api/personal-agent/proposals/prop_1/accept"],
  );
  assert.match(events.at(-1).message, /You said yes: Put “Old blog” away\?/);

  calls = [];
  await type(page.container, "stop");
  assert.deepEqual(
    calls.filter((call) => call.method === "POST").map((call) => call.path),
    ["/api/personal-agent/stop"],
  );
  assert.deepEqual(events.at(-1), {
    type: "notice.requested",
    message: "New work paused; 1 execution stop requested.",
  });
  assert.match(page.container.textContent, /New work paused/);
  assert.match(page.container.textContent, /execution stop receipts/);
  assert.doesNotMatch(page.container.textContent, /Everything is stopped/);
  await page.unmount();
});

test("what it's doing shows work waiting for an offline computer as waiting", async () => {
  overview = { agent, homeDeviceOnline: true };
  tasks = [{ ...task, waitingFor: "Studio" }];
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [{ id: "ws_budget", name: "Family budget" }],
    onEvent: () => {},
  });
  const text = page.container.textContent;
  assert.match(text, /Waiting for Studio to come online/);
  assert.doesNotMatch(text, /In progress/);
  tasks = [task];
  await page.unmount();
});

test("a message is durably received before runtime selection or continuation", async () => {
  overview = { agent, homeDeviceOnline: true };
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [],
    onEvent: () => {},
  });
  calls = [];
  await type(page.container, "add an Excel export");
  const sent = calls.find((call) => call.method === "POST");
  assert.equal(sent.path, "/api/personal-agent/inbox");
  assert.equal(sent.body.text, "add an Excel export");
  assert.ok(sent.body.messageId);
  assert.equal(
    calls.some(
      (call) =>
        call.method === "POST" && call.path.startsWith("/api/agent-sessions"),
    ),
    false,
  );
  await page.unmount();
});

test("after a move the conversation keeps its history; new messages go to the new home", async () => {
  overview = {
    agent: { ...agent, formerWorkspaceIds: ["ws_old"] },
    homeDeviceOnline: true,
  };
  calls = [];
  const page = await render(AssistantHome, {
    agentProfiles,
    devices,
    workspaces: [],
    onEvent: () => {},
  });
  await openStream();
  await settle();
  // The server reads the former project's sessions with the home's, in the
  // one thread read; no session is read apart.
  assert.ok(
    calls.some((call) => call.path === "/api/personal-agent/home-thread"),
  );
  assert.ok(
    !calls.some((call) => call.path.startsWith("/api/agent-sessions")),
    JSON.stringify(calls),
  );
  await type(page.container, "anything new?");
  const sent = calls.find((call) => call.method === "POST");
  assert.equal(sent.path, "/api/personal-agent/inbox");
  await page.unmount();
});

test("Channels: a direct chat the assistant takes is shown as the assistant's", async () => {
  const chat = {
    id: "route_1",
    appId: "xapp_1",
    workspaceId: "ws_project",
    kind: "p2p",
    chatId: "oc_123456",
    chatName: "Me and the bot",
    boundUserId: "usr_1",
    assistantWorkspaceId: "ws_pa",
    createdAt: iso(-60 * minute),
    updatedAt: iso(-60 * minute),
  };
  const bot = (workspaceId) => ({
    workspaceId,
    app: { id: "xapp_1", provider: "feishu", label: "Bot" },
    status: "connected",
    chats: [chat],
  });
  const base = {
    loading: false,
    pairing: false,
    onGenerateCode: async () => {},
    onUnbind: async () => {},
    onRefreshName: async () => {},
    currentUserId: "usr_1",
    workspaceNameOf: (id) =>
      id === "ws_project" ? "Family budget" : undefined,
  };
  const home = await render(FeishuChatsPanel, {
    ...base,
    bot: bot("ws_pa"),
    workspaceName: "Assistant",
  });
  assert.match(home.container.textContent, /Paired with “Family budget”/);
  assert.ok(
    ![...home.container.querySelectorAll("button")].some((node) =>
      /Unbind/.test(node.textContent),
    ),
    "managed where it was paired",
  );
  await home.unmount();
  const paired = await render(FeishuChatsPanel, {
    ...base,
    bot: bot("ws_project"),
    workspaceName: "Family budget",
  });
  assert.match(
    paired.container.textContent,
    /Your assistant answers this chat now/,
  );
  button(paired.container, "Assistant settings");
  button(paired.container, "Unbind");
  await paired.unmount();
});

test("settings: loosening the rules takes a second confirmation", async () => {
  overview = { agent, homeDeviceOnline: true };
  calls = [];
  const page = await render(AssistantSettings, {
    section: "rules",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  assert.match(page.container.textContent, /When to ask me/);
  await act(async () => button(page.container, "Hands off").click());
  await act(async () => button(page.container, "Save changes").click());
  assert.match(
    page.container.textContent,
    /This lets your assistant do more without asking/,
  );
  assert.ok(!calls.some((call) => call.method === "PUT"));
  await act(async () => button(page.container, "Yes, save").click());
  await settle();
  const put = calls.find((call) => call.method === "PUT");
  assert.equal(put.path, "/api/personal-agent/settings");
  assert.equal(put.body.policy.archive_workspace, "auto");
  assert.equal(put.body.policy.bind_connector, "ask");
  await page.unmount();
});

test("settings: connector levels share the page save line and device-held read is marked", async () => {
  overview = { agent, homeDeviceOnline: true };
  connectorAccounts = connectorAccounts.map((connector) => ({
    ...connector,
    level: "write",
    enabled: true,
  }));
  calls = [];
  const page = await render(AssistantSettings, {
    section: "connectors",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  await settle();
  const control = page.container.querySelector(
    '[aria-label="Access level for AWS CLI"]',
  );
  assert.ok(control);
  const read = [...control.querySelectorAll("[role=radio]")].find(
    (node) => node.textContent.trim() === "Read only",
  );
  assert.ok(read);
  await act(async () => read.click());
  assert.match(
    page.container.textContent,
    /Foundry cannot stop writes through an account that lives on a device yet/,
  );
  assert.match(page.container.textContent, /You have unsaved changes/);
  await act(async () => button(page.container, "Save changes").click());
  await settle();
  const connectorPut = calls.find(
    (call) =>
      call.method === "PUT" && call.path === "/api/personal-agent/connectors",
  );
  assert.deepEqual(connectorPut?.body, {
    levels: [
      { accountId: "acct_feishu", level: "write" },
      { accountId: "dev_mac:aws", level: "read" },
    ],
  });
  assert.ok(
    !calls.some(
      (call) =>
        call.method === "PUT" && call.path === "/api/personal-agent/settings",
    ),
    "an unchanged settings draft is not written",
  );
  await page.unmount();
});

test("settings navigation groups sections and marks the current page", async () => {
  overview = { agent, homeDeviceOnline: true };
  const page = await render(AssistantSettings, {
    section: "rules",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  const nav = page.container.querySelector(
    '[data-assistant-settings-nav="desktop"]',
  );
  assert.ok(nav);
  assert.equal(nav.getAttribute("aria-label"), "Settings sections");
  assert.deepEqual(
    [...nav.querySelectorAll("h2")].map((node) => node.textContent),
    ["Assistant", "Work", "Reach & limits"],
  );
  const current = nav.querySelector('[aria-current="page"]');
  assert.equal(current?.textContent.trim(), "When to ask me");
  assert.equal(current?.getAttribute("href"), "/assistant/settings/rules");
  assert.equal(current?.getAttribute("data-tone"), "surface");
  assert.match(current?.className ?? "", /data-\[state=active\]:bg-selection/);
  assert.doesNotMatch(current?.className ?? "", /shadow-selected/);
  assert.match(current?.className ?? "", /hover:bg-hover\b/);
  const panel = page.container.querySelector(
    '[data-assistant-settings-panel="rules"]',
  );
  assert.match(panel?.className ?? "", /fdy-panel-plain/);
  assert.match(panel?.className ?? "", /border-0/);
  assert.match(panel?.className ?? "", /bg-transparent/);
  assert.match(panel?.className ?? "", /shadow-none/);
  assert.match(panel?.className ?? "", /p-0/);
  assert.equal(panel?.querySelector("h2")?.textContent, "When to ask me");
  assert.match(panel?.textContent ?? "", /What it can do without asking/);
  assert.equal(
    page.container
      .querySelector("a[href='/assistant/settings']")
      ?.textContent.trim(),
    "All settings",
  );
  await page.unmount();
});

test("settings navigation shows a linked grouped index when no section is open", async () => {
  overview = { agent, homeDeviceOnline: true };
  const page = await render(AssistantSettings, {
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  const index = page.container.querySelector(
    '[data-assistant-settings-nav="index"]',
  );
  assert.ok(index);
  assert.equal(index.querySelector("[aria-current]"), null);
  assert.equal(
    index
      .querySelector("a[href='/assistant/settings/rules']")
      ?.textContent.includes("When to ask me"),
    true,
  );
  assert.match(index.textContent, /What it knows about you/);
  assert.match(index.textContent, /Which model handles each kind of work/);
  assert.match(index.textContent, /When a job counts as possibly stuck/);
  assert.equal(
    page.container
      .querySelector(
        '[data-assistant-settings-nav="desktop"] [aria-current="page"]',
      )
      ?.getAttribute("href"),
    "/assistant/settings/status",
  );
  await page.unmount();
});

test("settings: the simple interface is saved with the settings and reaches the shell", async () => {
  overview = { agent, homeDeviceOnline: true };
  calls = [];
  const events = [];
  const page = await render(AssistantSettings, {
    section: "entry",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: (event) => events.push(event),
  });
  await act(async () => button(page.container, "Simple").click());
  await act(async () => button(page.container, "Save changes").click());
  await settle();
  const put = calls.find((call) => call.method === "PUT");
  assert.equal(put.body.simpleInterface, true);
  assert.deepEqual(
    events.find((event) => event.type === "interface.changed"),
    { type: "interface.changed", mode: "simple" },
  );
  await page.unmount();
});

test("settings: another assistant's Feishu app is disabled and a free app is saved", async () => {
  const currentSummary = {
    id: "asst_current",
    name: "Personal",
    isDefault: true,
    workspaceId: "ws_pa",
    homeDeviceId: "dev_mac",
    state: "active",
    permissionPackageId: "pkg_current",
    feishuAppId: "xapp_personal",
    createdAt: iso(-60 * minute),
    updatedAt: iso(-60 * minute),
  };
  assistantSummaries = [
    currentSummary,
    {
      ...currentSummary,
      id: "asst_research",
      name: "Research",
      isDefault: false,
      permissionPackageId: "pkg_research",
      feishuAppId: "xapp_research",
    },
  ];
  const app = (id, label) => ({
    id,
    provider: "feishu",
    ownerUserId: "usr_1",
    visibility: "private",
    label,
    clientId: "cli_" + id,
    hasSecret: true,
    createdVia: "manual",
    createdAt: iso(-60 * minute),
    updatedAt: iso(-60 * minute),
  });
  externalAccounts = {
    providers: [],
    apps: [
      app("xapp_personal", "Personal Feishu"),
      app("xapp_research", "Research Feishu"),
      app("xapp_free", "Free Feishu"),
    ],
    accounts: [],
  };
  overview = {
    agent: {
      id: currentSummary.id,
      name: currentSummary.name,
      isDefault: true,
      ...agent,
      settings: { ...settings, feishuAppId: "xapp_personal" },
    },
    homeDeviceOnline: true,
  };
  calls = [];
  const page = await render(AssistantSettings, {
    section: "entry",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  try {
    const trigger = [...page.container.querySelectorAll("button")].find(
      (node) => node.getAttribute("aria-label")?.startsWith("Feishu app:"),
    );
    assert.ok(trigger);
    await act(async () =>
      trigger.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await settle();
    const options = [
      ...window.document.querySelectorAll('[role="menuitemradio"]'),
    ];
    const occupied = options.find((node) =>
      node.textContent.includes("Research Feishu"),
    );
    const free = options.find((node) =>
      node.textContent.includes("Free Feishu"),
    );
    const optionText = options.map((node) => node.textContent).join(" | ");
    assert.ok(occupied, optionText);
    assert.ok(free, optionText);
    assert.equal(occupied.disabled, true);
    assert.match(occupied.textContent, /Used by Research/);
    assert.equal(free.disabled, false);

    await act(async () => free.click());
    await settle();
    await act(async () => button(page.container, "Save changes").click());
    await settle();
    const put = calls.find(
      (call) => call.method === "PUT" && call.path.endsWith("/settings"),
    );
    assert.equal(put.body.feishuAppId, "xapp_free");
  } finally {
    assistantSummaries = [];
    externalAccounts = { providers: [], apps: [], accounts: [] };
    await page.unmount();
  }
});

test("settings: model preference saves separately from Assistant flow settings", async () => {
  calls = [];
  const page = await render(AssistantSettings, {
    section: "models",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    onEvent: () => {},
  });
  try {
    await settle();
    const preference = page.container.querySelector(
      '[aria-label="Your model preference"]',
    );
    assert.match(preference.value, /enough context/);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      ).set;
      setter.call(preference, "Prefer short reviews on a responsive model.");
      preference.dispatchEvent(new window.Event("input", { bubbles: true }));
      preference.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => button(page.container, "Save preference").click());
    await settle();
    assert.deepEqual(
      calls.find(
        (call) =>
          call.method === "PUT" && call.path === "/api/model-preference",
      )?.body,
      {
        preference: "Prefer short reviews on a responsive model.",
      },
    );
    assert.equal(
      calls.some(
        (call) =>
          call.method === "PUT" && call.path === "/api/personal-agent/settings",
      ),
      false,
    );
  } finally {
    await page.unmount();
  }
});

test("settings: moving the assistant sends the chosen computer and reads it again", async () => {
  const twoComputers = [
    ...devices,
    { id: "dev_pc", label: "Desktop", status: "connected", owned: true },
    { id: "dev_old", label: "Old laptop", status: "offline", owned: true },
  ];
  overview = { agent, homeDeviceOnline: true };
  calls = [];
  const events = [];
  const page = await render(AssistantSettings, {
    section: "status",
    onSectionChange: () => {},
    devices: twoComputers,
    agentProfiles,
    onEvent: (event) => events.push(event),
  });
  await act(async () => button(page.container, "Move").click());
  await settle();
  const move = calls.find((call) => call.path === "/api/personal-agent/home");
  assert.equal(move.method, "POST");
  assert.deepEqual(move.body, { deviceId: "dev_pc" });
  assert.ok(
    calls.some(
      (call) => call.method === "GET" && call.path === "/api/personal-agent",
    ),
    "the overview is read again after moving",
  );
  assert.deepEqual(events.at(-1), {
    type: "notice.requested",
    message: "Your assistant now lives on Desktop.",
  });
  await page.unmount();
});

test("settings: the activity reads as people speak, never ids or the assistant's instructions", async () => {
  overview = { agent, homeDeviceOnline: true };
  actions = [
    {
      id: "paa_1",
      tool: "update_workspace",
      argsSummary: 'update ws_trip; name "Trip"',
      workspaceId: "ws_trip",
      decision: "ask",
      outcome: "proposed",
      createdAt: "2026-10-15T00:00:00Z",
    },
    {
      id: "paa_2",
      tool: "rename_workspace",
      argsSummary: "Shall I rename “Travel” to “Trip”?",
      workspaceId: "ws_trip",
      outcome: "applied",
      confirmedVia: "web",
      createdAt: "2026-10-15T00:01:00Z",
    },
    {
      id: "paa_3",
      tool: "create_workspace",
      argsSummary: 'create "Garden" (empty)',
      outcome: "refused",
      refusal: "limit",
      error: "limit reached: Tell them plainly you cannot do more now",
      createdAt: "2026-10-15T00:02:00Z",
    },
  ];
  const page = await render(AssistantSettings, {
    section: "activity",
    onSectionChange: () => {},
    devices,
    agentProfiles,
    workspaces: [{ id: "ws_trip", name: "Trip" }],
    onEvent: () => {},
  });
  await settle();
  const text = page.container.textContent;
  assert.match(text, /Trip/);
  assert.match(text, /Shall I rename “Travel” to “Trip”\?/);
  for (const internal of [
    "ws_trip",
    "update ws",
    "Tell them plainly",
    'create "Garden"',
  ])
    assert.ok(!text.includes(internal), `the activity shows ${internal}`);
  actions = [];
  await page.unmount();
});

test("a proposal card answers once, then shows what became of it", async () => {
  const answers = [];
  const page = await render(ProposalCard, {
    proposal,
    onAnswer: async (accept) => answers.push(accept),
  });
  assert.match(page.container.textContent, /Needs your OK/);
  assert.match(page.container.textContent, /Put “Old blog” away\?/);
  await act(async () => button(page.container, "No thanks").click());
  assert.deepEqual(answers, [false]);
  await page.unmount();

  const decided = await render(ProposalCard, {
    proposal: { ...proposal, status: "expired" },
    onAnswer: async () => {},
  });
  assert.match(decided.container.textContent, /Expired — nothing was changed/);
  assert.equal(decided.container.querySelectorAll("button").length, 0);
  await decided.unmount();
});

test("a connector write proposal names the account beside its summary", async () => {
  const connectorProposal = {
    ...proposal,
    kind: "connector_write",
    spec: {
      accountId: "acct_cf",
      accountName: "Work Cloudflare",
      connector: "cloudflare",
    },
    summary: "Delete the old DNS record?",
  };
  const page = await render(ProposalCard, {
    proposal: connectorProposal,
    onAnswer: async () => {},
  });
  assert.match(page.container.textContent, /Delete the old DNS record\?/);
  assert.match(page.container.textContent, /Account:\s*Work Cloudflare/);
  assert.ok(button(page.container, "OK"));
  assert.ok(button(page.container, "No thanks"));
  await page.unmount();
});

test("a channel change proposal names its kind beside its summary", async () => {
  const channelProposal = {
    ...proposal,
    kind: "channel_change",
    summary: "Shall I change the message channel “Ops”: enabled?",
  };
  const page = await render(ProposalCard, {
    proposal: channelProposal,
    onAnswer: async () => {},
  });
  assert.match(
    page.container.textContent,
    /Shall I change the message channel “Ops”: enabled\?/,
  );
  assert.match(page.container.textContent, /Kind:\s*Message channel/);
  assert.ok(button(page.container, "OK"));
  await page.unmount();
});

test("memory location is independent from the assistant home and survives an offline source", async () => {
  overview = { agent, homeDeviceOnline: true };
  calls = [];
  knowledgeVaults = [];
  const page = await render(AssistantSettings, {
    section: "memory",
    onSectionChange: () => {},
    devices: [
      {
        id: "dev_memory",
        label: "Memory desktop",
        status: "connected",
        owned: true,
      },
      ...devices,
    ],
    workspaces: [],
    agentProfiles,
    onEvent: () => {},
  });
  try {
    assert.match(
      page.container.textContent,
      /This can differ from the device that runs your assistant/,
    );
    await act(async () =>
      button(page.container, "Set memory location").click(),
    );
    await settle();
    const capture = calls.find(
      (call) =>
        call.method === "POST" &&
        call.path === "/api/personal-agent/knowledge/vaults",
    );
    assert.equal(capture.body.deviceId, "dev_memory");
    assert.equal(capture.body.createNew, true);
    assert.ok(
      !calls.some(
        (call) =>
          call.method === "POST" && call.path === "/api/personal-agent/home",
      ),
    );
    assert.match(page.container.textContent, /Memory desktop/);
    assert.match(
      page.container.textContent,
      /prepared or is temporarily unavailable/,
    );
  } finally {
    await page.unmount();
    knowledgeVaults = [];
  }
});

test("assistant conversation never attributes a helper handoff to the person", () => {
  const at = iso(0);
  const input = {
    id: "helper-input",
    prompt: "internal execution receipt",
    at,
    sentBySessionId: "helper",
  };
  for (const present of [false, true]) {
    const session = {
      ...assistantSession,
      input,
      events: present
        ? [
            {
              id: "helper-event",
              sessionId: assistantSession.id,
              at,
              label: "User message",
              detail: input.prompt,
              metadata: { sentBySessionId: "helper" },
              message: { id: input.id, kind: "user", text: input.prompt, at },
            },
          ]
        : [],
    };
    assert.equal(
      model
        .assistantLines([session])
        .some((line) => line.role === "person" && line.text === input.prompt),
      false,
    );
  }
});

test("the flows' topology draws as a Mermaid flowchart: flows are boxes, events dashed, links labelled", async () => {
  const { topologyChart } =
    await import("../src/features/personal-agent/settings-models.tsx");
  const chart = topologyChart((step) =>
    step === "you" ? 'Your "messages"' : `<${step}>`,
  );
  const lines = chart.split("\n");
  assert.equal(lines[0], "flowchart TB");
  // Each step is drawn once, even where chains meet.
  assert.equal(lines.filter((line) => /^ {2}digest\[/.test(line)).length, 1);
  assert.ok(lines.includes('  you("Your #quot;messages#quot;"):::event'));
  assert.ok(lines.includes('  coordinator["<coordinator>"]:::flow'));
  assert.ok(lines.includes('  coordinator -->|"<dispatch>"| helper'));
  assert.ok(lines.includes('  helper -->|"<report>"| notices'));
  assert.ok(lines.includes("  notices --> coordinator"));
  assert.ok(lines.includes('  governance -->|"<patch>"| digest'));
  assert.ok(lines.includes("  entries --> memory"));
  // A link's label never becomes a box of its own.
  assert.ok(
    !lines.some((line) => /^ {2}(dispatch|report|patch)[[(]/.test(line)),
  );
});

test("each of the assistant's flows chooses its model, with its trigger and the topology", async () => {
  const { ModelsSection } =
    await import("../src/features/personal-agent/settings-models.tsx");
  let draft = {
    ...settings,
    runDefault: {
      profileId: "claude_local",
      runtime: "claude",
      model: "smart-model",
      effort: "high",
    },
    roleOverrides: {},
  };
  const home = { id: "home", label: "Synthetic desktop", status: "connected" };
  const laptop = { id: "laptop", label: "Laptop", status: "connected" };
  const profile = (id, deviceId, runtime, status = "healthy") => ({
    id,
    deviceId,
    runtime,
    label: `${runtime} ${id}`,
    status,
    models: runtime === "codex" ? ["cheap-model"] : ["smart-model"],
    configScope: "device",
    connectionType: "local_login",
  });
  const agentProfiles = [
    profile("claude_local", "home", "claude"),
    profile("codex_local", "home", "codex"),
    profile("codex_local", "laptop", "codex", "unavailable"),
  ];
  let page;
  const rerender = async () => {
    await page?.unmount();
    page = await render(ModelsSection, {
      draft,
      change: (patch) => {
        draft = { ...draft, ...patch };
      },
      home,
      devices: [home, laptop],
      workspaces: [],
      agentProfiles,
    });
  };
  await rerender();
  const select = (name) =>
    [...page.container.querySelectorAll("button")].find(
      (b) =>
        b.getAttribute("aria-label") === name ||
        b.getAttribute("aria-label")?.startsWith(`${name}: `),
    );
  const radio = (group, name) =>
    [
      ...page.container.querySelectorAll(
        `[aria-label="${group} Runs on"] [role="radio"]`,
      ),
    ].find((b) => b.textContent.trim() === name);
  const text = page.container.textContent;
  assert.doesNotMatch(text, /Default execution model/);
  // Every flow, with when it runs.
  for (const title of [
    "Conversation and planning",
    "Project summaries",
    "Memory upkeep",
    "Project upkeep",
  ])
    assert.match(text, new RegExp(title));
  assert.match(text, /Runs on every message you send/);
  assert.match(text, /about a minute after your knowledge entries change/);
  assert.match(text, /keep the project's own default/);
  assert.ok(
    page.container.querySelector(
      `ol[aria-label="How your assistant's flows start one another"]`,
    ),
  );
  for (const name of [
    "Conversation and planning Model provider",
    "Conversation and planning Model",
    "Conversation and planning Reasoning effort",
  ])
    assert.equal(select(name)?.disabled, false, name);
  // Judgement-heavy upkeep flows follow the assistant by default.
  for (const group of ["Project summaries", "Memory upkeep", "Project upkeep"])
    assert.equal(
      radio(group, "Same as the assistant").getAttribute("aria-checked"),
      "true",
      group,
    );

  await act(async () => radio("Memory upkeep", "Choose one").click());
  // Nothing saved until a provider is chosen; the choice stays shown.
  assert.equal(draft.roleOverrides.memory, undefined);
  assert.equal(select("Memory upkeep Model").disabled, true);
  assert.equal(
    select("Memory upkeep If it can't run on a computer").disabled,
    true,
  );

  draft = {
    ...draft,
    roleOverrides: {
      ...draft.roleOverrides,
      digest: {
        profileId: "codex_local",
        runtime: "codex",
        model: "cheap-model",
        effort: "low",
      },
    },
  };
  await rerender();
  assert.equal(
    radio("Project summaries", "Choose one").getAttribute("aria-checked"),
    "true",
  );
  assert.match(select("Project summaries Model").textContent, /cheap-model/);
  assert.equal(
    select("Project summaries If it can't run on a computer").disabled,
    false,
  );
  // Another flow's own choice leaves the rest as they were.
  assert.equal(
    radio("Project upkeep", "Same as the assistant").getAttribute(
      "aria-checked",
    ),
    "true",
  );

  await act(async () =>
    radio("Project summaries", "Same as the assistant").click(),
  );
  assert.equal(draft.roleOverrides.digest, undefined);
  assert.equal(draft.runDefault.model, "smart-model");

  // A model catalog read stays inside its select: the busy trigger shows the
  // wait without adding a helper row that changes the three-column layout.
  const finishModels = [];
  const regularFetch = globalThis.fetch;
  agentProfiles.push(profile("slow_models", "home", "codex"));
  globalThis.fetch = (input, init = {}) => {
    const url = new URL(String(input), "https://foundry.example");
    if (
      (init.method ?? "GET").toUpperCase() === "POST" &&
      url.pathname === "/api/agent-profiles/models"
    )
      return new Promise((resolve) => {
        finishModels.push(() =>
          resolve(
            new Response(JSON.stringify([{ id: "slow-model" }]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        );
      });
    return regularFetch(input, init);
  };
  draft = {
    ...draft,
    runDefault: {
      profileId: "slow_models",
      runtime: "codex",
      model: "slow-model",
      effort: "low",
    },
  };
  await rerender();
  const loadingModel = select("Conversation and planning Model");
  assert.equal(loadingModel.getAttribute("aria-busy"), "true");
  assert.equal(loadingModel.disabled, true);
  assert.ok(loadingModel.querySelector("svg.fdy-spinner"));
  assert.equal(
    select("Conversation and planning Model provider").disabled,
    false,
  );
  assert.equal(
    select("Conversation and planning Reasoning effort").disabled,
    false,
  );
  await act(async () => {
    finishModels.forEach((finish) => finish());
    await settle();
  });
  globalThis.fetch = regularFetch;
  assert.equal(select("Conversation and planning Model").disabled, false);
  assert.equal(
    select("Conversation and planning Model").hasAttribute("aria-busy"),
    false,
  );
  await page.unmount();
});

test("role settings load the person's account catalog independently of the active workspace", async () => {
  overview = {
    agent: {
      ...agent,
      settings: {
        ...settings,
        runDefault: {
          profileId: "prof_claude",
          deviceId: "dev_mac",
          runtime: "claude",
        },
      },
    },
    homeDeviceOnline: true,
  };
  calls = [];
  const page = await render(AssistantSettings, {
    section: "models",
    onSectionChange: () => {},
    devices,
    agentProfiles: [],
    workspaces: [],
    onEvent: () => {},
  });
  assert.ok(calls.some((c) => c.path === "/api/agent-profiles"));
  assert.match(page.container.textContent, /Claude login/);
  assert.doesNotMatch(page.container.textContent, /Unavailable: prof_claude/);
  await page.unmount();
  overview = { agent, homeDeviceOnline: true };
});

test("maintenance preview distinguishes new files from modified files", async () => {
  const existingHash = "a".repeat(64);
  maintenanceJobs = [
    {
      id: "job_patch",
      role: "governance",
      workspaceId: "ws_project",
      eventKey: "review-patches",
      status: "review",
      revision: 3,
      attempt: 1,
      dueAt: iso(0),
      createdAt: iso(-minute),
      updatedAt: iso(0),
      result: {
        summary: "Split the root instructions",
        findings: [],
        patches: [
          {
            path: "docs/release.md",
            baseHash: "",
            content: "# Release\n",
            reason: "Move the release workflow out of the root file",
          },
          {
            path: "apps/web/AGENTS.md",
            baseHash: existingHash,
            content: "# Web\n",
            reason: "Clarify the web instructions",
          },
        ],
      },
    },
  ];
  maintenancePreviewReplies = {
    0: {
      operationId: "preview-new",
      path: "docs/release.md",
      hash: "missing",
      content: "",
      state: "read",
    },
    1: {
      operationId: "preview-modified",
      path: "apps/web/AGENTS.md",
      hash: existingHash,
      content: "# Web\n",
      state: "read",
    },
  };
  const page = await render(WorkspaceUpkeep, {
    workspace: { id: "ws_project", name: "Project", accessRole: "owner" },
  });
  try {
    const reviews = [...page.container.querySelectorAll("button")].filter(
      (node) => node.textContent.trim() === "Review change",
    );
    assert.equal(reviews.length, 2);
    await act(async () => reviews[0].click());
    await settle();
    assert.match(document.body.textContent, /New file/);
    await act(async () => reviews[1].click());
    await settle();
    assert.match(document.body.textContent, /Modified file/);
  } finally {
    maintenanceJobs = [];
    maintenancePreviewReplies = {};
    await page.unmount();
  }
});

test("a completed item keeps evidence in compact details and does not ask for verification again", async () => {
  const { ItemPlan } =
    await import("../src/features/personal-agent/person-list-plan.tsx");
  const item = {
    id: "done-item",
    status: "done",
    plan: {
      mode: "execute",
      progress: "review",
      evidence: [
        {
          kind: "file",
          ref: "result.md",
          summary: "verified synthetic result",
        },
      ],
    },
  };
  const page = await render(ItemPlan, {
    item,
    items: [item],
    workspaces: [],
    operations: [
      {
        id: "done-op",
        itemId: item.id,
        status: "review",
        reason: "execution_completed_requires_evidence",
        createdAt: iso(0),
      },
    ],
  });
  const details = page.container.querySelector("[data-plan-details]");
  assert.equal(details.hidden, true);
  assert.match(page.container.textContent, /Result available/);
  assert.doesNotMatch(
    page.container.textContent,
    /still needs verification|Review result/,
  );
  assert.match(details.textContent, /verified synthetic result/);
  await page.unmount();
});

test("completion evidence leaves out entries with nothing to show and keeps a reference without a summary", async () => {
  const { ItemPlan } =
    await import("../src/features/personal-agent/person-list-plan.tsx");
  const item = {
    id: "empty-evidence",
    status: "done",
    plan: {
      mode: "execute",
      evidence: [
        { kind: "file", ref: "acc-fb6b/a.txt", summary: "" },
        { kind: "note", ref: "  ", summary: "   " },
      ],
    },
  };
  const page = await render(ItemPlan, {
    item,
    items: [item],
    workspaces: [],
    operations: [],
  });
  const details = page.container.querySelector("[data-plan-details]");
  const entries = [...details.querySelectorAll("li")];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].textContent.trim(), "acc-fb6b/a.txt");
  await page.unmount();

  const none = {
    ...item,
    plan: {
      mode: "execute",
      evidence: [{ kind: "note", ref: "", summary: "" }],
    },
  };
  const bare = await render(ItemPlan, {
    item: none,
    items: [none],
    workspaces: [],
    operations: [],
  });
  assert.doesNotMatch(bare.container.textContent, /Completion evidence/);
  assert.equal(bare.container.querySelectorAll("li").length, 0);
  await bare.unmount();
});

test("an open item whose run the assistant checked shows the result, not a pending check", async () => {
  const { ItemPlan } =
    await import("../src/features/personal-agent/person-list-plan.tsx");
  const item = {
    id: "checked-item",
    status: "open",
    plan: {
      mode: "execute",
      progress: "review",
      evidence: [
        {
          kind: "session",
          ref: "sess_helper",
          summary: "assistant ran health, write and read itself",
          observedAt: "2026-11-23T17:15:30Z",
        },
      ],
    },
  };
  const run = (createdAt) => ({
    id: "checked-op",
    itemId: item.id,
    status: "review",
    reason: "execution_completed_requires_evidence",
    sessionId: "sess_helper",
    createdAt,
  });
  const page = await render(ItemPlan, {
    item,
    items: [item],
    workspaces: [],
    operations: [run("2026-11-23T17:11:49.649620741Z")],
  });
  assert.match(page.container.textContent, /Result available/);
  assert.doesNotMatch(
    page.container.textContent,
    /Result to review|still needs verification|Review result/,
  );
  await page.unmount();

  // Evidence from an earlier run of the same session does not check a later one.
  const later = await render(ItemPlan, {
    item,
    items: [item],
    workspaces: [],
    operations: [run("2026-11-23T17:20:00Z")],
  });
  assert.match(later.container.textContent, /Result to review/);
  assert.doesNotMatch(later.container.textContent, /Result available/);
  await later.unmount();
});

test("checking an item complete does not present its unsettled execution as stopped", async () => {
  const { ItemPlan } =
    await import("../src/features/personal-agent/person-list-plan.tsx");
  const item = {
    id: "manual-done",
    status: "done",
    plan: { mode: "execute", progress: "working" },
  };
  const page = await render(ItemPlan, {
    item,
    items: [item],
    workspaces: [],
    operations: [
      {
        id: "running-op",
        itemId: item.id,
        status: "delivered",
        createdAt: iso(0),
      },
    ],
  });
  assert.match(
    page.container.querySelector('[role="status"]').textContent,
    /may still be running/,
  );
  await page.unmount();
});

test("completion evidence opens its owner workspace instead of the workspace currently in the sidebar", async () => {
  const { ItemPlan } =
    await import("../src/features/personal-agent/person-list-plan.tsx");
  const oldURL = window.location.href;
  const item = {
    id: "cross-domain-evidence",
    status: "done",
    plan: {
      workspaceId: "ws_domain",
      workRefs: [
        {
          kind: "session",
          id: "sess_owner",
          workspaceId: "ws_owner",
          relation: "executing",
        },
      ],
      evidence: [
        {
          kind: "session",
          ref: "sess_owner#completed-input",
          summary: "verified result",
        },
      ],
    },
  };
  const page = await render(ItemPlan, {
    item,
    items: [item],
    operations: [],
    workspaces: [],
  });
  await act(async () => button(page.container, "Open evidence").click());
  assert.equal(window.location.pathname, "/chats/sess_owner");
  assert.equal(
    new URL(window.location.href).searchParams.get("workspace"),
    "ws_owner",
  );
  await page.unmount();
  window.history.replaceState(null, "", oldURL);
});

test("item plan preserves routing, dependencies and an unknown execution without claiming completion", async () => {
  const { ItemDetail } =
    await import("../src/features/personal-agent/items-detail.tsx");
  const { ItemDetailPane } =
    await import("../src/features/personal-agent/items-detail-pane.tsx");
  const item = {
    id: "item-plan",
    text: "Compare synthetic options",
    status: "open",
    owner: "assistant",
    createdAt: iso(-minute),
    updatedAt: iso(0),
    revision: 3,
    intentRevision: 2,
    remind: false,
    helpers: [],
    plan: {
      mode: "execute",
      progress: "waiting",
      workspaceId: "ws_trip",
      nextAction: "Review the existing comparison",
      waitingFor: "Owner receipt",
      route: {
        kind: "continue",
        reason: "The previous owner already has the sources",
        needsClarification: false,
      },
      dependencies: ["before"],
      workRefs: [
        {
          kind: "session",
          id: "sess_synthetic",
          workspaceId: "ws_trip",
          relation: "executing",
        },
      ],
    },
  };
  const before = {
    id: "before",
    text: "Agree on criteria",
    status: "open",
    owner: "person",
    remind: false,
    createdAt: iso(-minute),
    updatedAt: iso(0),
    helpers: [],
  };
  const props = {
    assistantId: undefined,
    detail: { item, events: [] },
    error: "",
    items: [before],
    operations: [
      {
        id: "op-synthetic",
        itemId: item.id,
        status: "unknown",
        createdAt: iso(0),
        workspaceId: "ws_trip",
        sessionId: "sess_synthetic",
      },
    ],
    workspaces: [{ id: "ws_trip", name: "Comparison" }],
    onBack: () => {},
    onOpenAssistant: () => {},
    onChanged: async () => {},
    onDeleted: () => {},
  };
  const pane = await render(ItemDetailPane, {
    ...props,
    tab: "execution",
    onClose() {},
    onTab() {},
    insideDialog: false,
  });
  const details = pane.container;
  assert.match(details.textContent, /Execution plan/);
  assert.match(details.textContent, /previous owner already has the sources/);
  assert.match(details.textContent, /Waiting on: Agree on criteria/);
  assert.match(details.textContent, /Outcome unknown/);
  assert.match(details.textContent, /Reconcile its existing conversation/);
  await pane.unmount();
  const page = await render(ItemDetail, { ...props, onOpenPanel() {} });
  // Asking the assistant to continue sits in the item's menu, not on a line.
  assert.equal(
    [...page.container.querySelectorAll("button")].some(
      (node) => node.textContent.trim() === "Ask the assistant to continue",
    ),
    false,
  );
  const trigger = [...page.container.querySelectorAll("button")].find((node) =>
    (node.getAttribute("aria-label") ?? "").includes(item.text),
  );
  await act(async () => {
    trigger.dispatchEvent(
      new window.PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    trigger.click();
  });
  const entry = [...document.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent.trim() === "Ask the assistant to continue",
  );
  assert.ok(entry);
  await page.unmount();
});
