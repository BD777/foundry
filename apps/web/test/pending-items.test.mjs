import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";
import { flushRadixTimers } from "./radix-cleanup.mjs";
import {
  agentQuestionReplyText,
  nativeQuestionItemId,
  parseAgentQuestionReply,
} from "@bd777/foundry-protocol";

const { window, createRoot } = await setupDom({
  url: "https://foundry.example/",
  // The lists follow the person's announcements (live/).
  stubEventSource: true,
});
const { i18n } = await import("../src/i18n/index.ts");
await i18n.changeLanguage("en");
const {
  groupPendingItems,
  pendingCards,
  pendingForSession,
  pendingFailure,
  pendingHeadline,
  pendingFocusItemId,
  pendingInboxReason,
  pendingItemDomId,
  pendingOptionLabel,
  pendingMatchesAssistant,
  pendingOrigin,
  pendingPrimary,
  pendingReplyHintKey,
  pendingReplyRoute,
  pendingReplyText,
  pendingStatusKey,
  textContains,
} = await import("../src/features/pending/pending-model.ts");
const { PendingFeature } =
  await import("../src/features/pending/pending-feature.tsx");
const { usePendingItems } =
  await import("../src/features/pending/use-pending-items.ts");
const { parseAppRoute, pathForAppRoute } = await import("../src/lib/routes.ts");
const { liveStore, pendingInbox } = await import("../src/live/index.ts");
// Each test reads its own server: lists an earlier test left held in the
// live store are not shown again.
beforeEach(() => liveStore.clear());
// Nothing held keeps the stream, and so the process, open.
afterEach(() => liveStore.clear());
const { issuesEnabled } = await import("../src/lib/feature-flags.ts");

const item = (fields) => ({
  id: "pnd_1",
  workspaceId: "ws_1",
  workspaceName: "Project",
  sessionId: "sess_1",
  sessionTitle: "Fix the export",
  source: "question",
  state: "open",
  title: "Keep the closed rows blocked?",
  excerpt: "Keep the closed rows blocked?",
  occurrences: 1,
  createdAt: "2026-10-29T08:00:00Z",
  updatedAt: "2026-10-29T08:00:00Z",
  ...fields,
});

test("the assistant's own conversation groups under the assistant or the item it asks about, never under its title", () => {
  const home = { id: "asst_1", name: "", isDefault: true };
  // Its title is only its first message.
  const conversation = {
    sessionId: "sess_home",
    sessionTitle: "notes/old-draft-test-2.txt 也不要了，直接删掉",
    conversationAssistant: home,
  };
  const items = [
    item({
      id: "ask",
      source: "assistant_question",
      assistantId: "asst_1",
      ...conversation,
      updatedAt: "2026-10-29T10:00:00Z",
    }),
    // A failure there carries no assistant of its own; the conversation names it.
    item({
      id: "failed",
      source: "turn_failed",
      ...conversation,
      updatedAt: "2026-10-29T09:00:00Z",
    }),
    item({
      id: "about-item",
      source: "assistant_question",
      assistantId: "asst_1",
      ...conversation,
      itemId: "pai_1",
      itemText: "Move the backup to daytime",
      updatedAt: "2026-10-29T08:00:00Z",
    }),
    item({ id: "chat", updatedAt: "2026-10-29T07:00:00Z" }),
  ];
  const groups = groupPendingItems(
    items,
    "open",
    "Untitled",
    "Personal",
    "Default assistant",
    "For your information",
    (text) => `Item: ${text}`,
  );
  assert.deepEqual(
    groups.map((group) => [
      group.key,
      group.title,
      group.sessionId,
      group.items.map((x) => x.id),
    ]),
    [
      ["assistant:asst_1", "Default assistant", undefined, ["ask", "failed"]],
      [
        "item:pai_1",
        "Item: Move the backup to daytime",
        undefined,
        ["about-item"],
      ],
      ["session:sess_1", "Fix the export", "sess_1", ["chat"]],
    ],
  );
  // The card's origin and the assistant filter name the same assistant.
  const failed = items[1];
  assert.deepEqual(
    pendingOrigin(failed, "Untitled", "Personal", "Default assistant"),
    {
      kind: "assistant",
      name: "Default assistant",
    },
  );
  assert.equal(pendingMatchesAssistant(failed, "assistant:asst_1"), true);
  assert.equal(pendingMatchesAssistant(failed, "none"), false);
});

test("items group by chat or Issue, newest first, open apart from resolved", () => {
  const items = [
    item({ id: "a", updatedAt: "2026-10-29T08:00:00Z" }),
    item({
      id: "b",
      sessionId: "sess_2",
      sessionTitle: "",
      updatedAt: "2026-10-29T09:00:00Z",
    }),
    item({ id: "c", state: "replied", updatedAt: "2026-10-29T10:00:00Z" }),
    item({
      id: "d",
      source: "issue_question",
      issueId: "iss_1",
      title: "Ship it",
      updatedAt: "2026-10-29T07:00:00Z",
    }),
  ];
  const open = groupPendingItems(items, "open", "Untitled");
  assert.deepEqual(
    open.map((group) => [group.key, group.title, group.items.map((x) => x.id)]),
    [
      ["session:sess_2", "Untitled", ["b"]],
      ["session:sess_1", "Fix the export", ["a"]],
      ["issue:iss_1", "Ship it", ["d"]],
    ],
  );
  assert.deepEqual(
    groupPendingItems(items, "resolved", "Untitled").map((group) =>
      group.items.map((x) => x.id),
    ),
    [["c"]],
  );
  // A chat's own list leaves its Issue's question out and puts open first.
  assert.deepEqual(
    pendingForSession(items, "sess_1").map((x) => x.id),
    ["a", "c"],
  );
});

test("an item names its assistant, chat or project and filters by that scope", () => {
  const work = item({
    id: "work",
    assistantId: "asst_work",
    assistantName: "Work",
  });
  const chat = item({ id: "chat" });
  const project = item({
    id: "project",
    sessionId: undefined,
    sessionTitle: undefined,
  });
  const personal = item({
    id: "personal",
    source: "account",
    workspaceId: "",
    workspaceName: "",
    sessionId: undefined,
    sessionTitle: undefined,
  });
  assert.deepEqual(pendingOrigin(work, "Untitled", "Personal", "Default"), {
    kind: "assistant",
    name: "Work",
  });
  assert.deepEqual(pendingOrigin(chat, "Untitled", "Personal", "Default"), {
    kind: "chat",
    name: "Fix the export",
  });
  assert.deepEqual(pendingOrigin(project, "Untitled", "Personal", "Default"), {
    kind: "project",
    name: "Project",
  });
  assert.deepEqual(pendingOrigin(personal, "Untitled", "Personal", "Default"), {
    kind: "personal",
    name: "Personal",
  });
  assert.equal(pendingMatchesAssistant(work, "assistant:asst_work"), true);
  assert.equal(pendingMatchesAssistant(chat, "assistant:asst_work"), false);
  assert.equal(pendingMatchesAssistant(chat, "none"), true);
  assert.equal(pendingMatchesAssistant(work, "all"), true);
});

test("a reply quotes the item's own words, line by line", () => {
  assert.equal(
    pendingReplyText(
      item({ excerpt: "Line one\n\nLine two" }),
      "  Keep them  ",
    ),
    "> Line one\n>\n> Line two\n\nKeep them",
  );
});

test("a reply that starts with a skill leads, so the agent runs it; the quote follows", () => {
  const failed = item({ source: "turn_failed", excerpt: "Build broke" });
  assert.equal(
    pendingReplyText(failed, "/code-review the last commit"),
    "/code-review the last commit\n\n> Build broke",
  );
  assert.equal(pendingReplyText(failed, "/debug"), "/debug\n\n> Build broke");
  // A path is no skill.
  assert.equal(
    pendingReplyText(failed, "/etc/hosts is wrong"),
    "> Build broke\n\n/etc/hosts is wrong",
  );
});

test("a question's reply names the runtime's call id, as the question card does", () => {
  const asked = item({
    source: "question",
    title: "a.txt or b.txt?",
    messageId: "01a1eca1-8475-7bbe-b3b9-5b01c61d7d28/call_7aa501bc",
    sessionId: "sess_helper",
  });
  assert.equal(
    pendingReplyText(asked, "b.txt"),
    agentQuestionReplyText(
      "call_7aa501bc",
      [{ title: "a.txt or b.txt?" }],
      ["b.txt"],
    ),
  );
  assert.equal(nativeQuestionItemId("turn-1/call_x"), "call_x");
  assert.equal(nativeQuestionItemId("call_x"), "call_x");
});

test("an item's words are shown once: the excerpt only when it adds to the headline", () => {
  assert.deepEqual(pendingHeadline(item({})), {
    text: "Keep the closed rows blocked?",
    showExcerpt: false,
  });
  const failed = item({
    source: "turn_failed",
    title: "API Error: 503",
    excerpt: "API Error: 503\nretry later",
  });
  assert.equal(pendingHeadline(failed).showExcerpt, true);
  const denied = item({
    source: "needs_hands",
    rule: "permission",
    title: "cat: /etc/shadow: Permission denied",
    excerpt: "cat: /etc/shadow: Permission denied",
  });
  assert.deepEqual(pendingHeadline(denied), {
    text: denied.title,
    pathDenied: "/etc/shadow",
    showExcerpt: false,
  });
  const traceback = item({
    source: "needs_hands",
    rule: "permission",
    title: "Traceback (most recent call last):",
    excerpt:
      "Traceback (most recent call last):\n  File x\nPermissionError: [Errno 13] Permission denied: '/etc/shadow'",
  });
  assert.equal(pendingHeadline(traceback).pathDenied, "/etc/shadow");
  assert.equal(pendingHeadline(traceback).showExcerpt, true);
  const issue = item({
    source: "issue_question",
    issueId: "iss_1",
    title: "Ship it",
    excerpt: "May I deploy?",
  });
  assert.deepEqual(pendingHeadline(issue), {
    text: "Ship it",
    showExcerpt: true,
  });
});

test("a failed turn is read for what fixes it, and every item has one first action", () => {
  const failed = (text) =>
    item({ source: "turn_failed", title: text.split("\n")[0], excerpt: text });
  assert.deepEqual(
    pendingFailure(
      failed(
        "You've hit your weekly limit · resets Nov 6, 2pm (America/Toronto)",
      ),
    ),
    { kind: "usage_limit", resets: "Nov 6, 2pm (America/Toronto)" },
  );
  assert.deepEqual(pendingFailure(failed("rate_limit_exceeded")), {
    kind: "usage_limit",
  });
  assert.deepEqual(
    pendingFailure(
      failed(
        "This chat uses foundry_codex_provider_llm_gateway, but your current provider is openai. Switch to foundry_codex_provider_llm_gateway to continue.",
      ),
    ),
    {
      kind: "provider_mismatch",
      chatProvider: "foundry_codex_provider_llm_gateway",
      currentProvider: "openai",
    },
  );
  assert.equal(
    pendingFailure(failed("write: ENOSPC: no space left on device")).kind,
    "disk_full",
  );
  assert.equal(
    pendingFailure(failed("Codex exited with code 1")).kind,
    "other",
  );
  assert.equal(pendingFailure(item({})), undefined);

  assert.equal(pendingPrimary(item({ options: ["A", "B"] })), "options");
  assert.equal(pendingPrimary(item({})), "reply");
  assert.equal(pendingPrimary(failed("boom")), "open");
  assert.equal(
    pendingPrimary(item({ source: "needs_hands", rule: "permission" })),
    "open",
  );
  assert.equal(
    pendingPrimary(item({ source: "account", sessionId: undefined })),
    "open",
  );
  assert.equal(pendingPrimary(item({ state: "done" })), "none");
});

test("an option drops the Agent's own recommended mark", () => {
  assert.equal(pendingOptionLabel("Alpha (Recommended)"), "Alpha");
  assert.equal(pendingOptionLabel("保留（推荐）"), "保留");
  assert.equal(pendingOptionLabel("Beta"), "Beta");
});

test("the Pending page has its own global route", () => {
  assert.deepEqual(parseAppRoute("/pending"), { view: "pending" });
  assert.equal(pathForAppRoute({ view: "pending" }), "/pending");
});

const answer = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** The Server's side of an answer: the write is done, with its outcome, and held on its group. */
function serverDecides(list, id, outcome, held = true) {
  const entry = list.items.find((candidate) => candidate.id === id);
  Object.assign(entry, {
    state: "done",
    answer: outcome.status,
    answerReason: outcome.error,
  });
  entry.connectorWrite = { ...entry.connectorWrite, groupHeld: held };
}

/** Answers to a write's /decide as the Server does, and keeps `list` as the Server would list it. */
function serverAnswering(list, calls, outcomes) {
  const listing = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const decided = String(url).match(/pending-items\/([^/]+)\/decide/);
    if (!decided) return listing(url, init);
    calls.push({
      path: String(url),
      method: init.method,
      body: JSON.parse(init.body),
    });
    const outcome = outcomes[decided[1]] ?? { status: "accepted" };
    serverDecides(list, decided[1], outcome);
    return answer(outcome);
  };
}

function Page() {
  const pending = usePendingItems();
  return createElement(PendingFeature, { pending });
}

async function render(list) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    calls.push({
      path,
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    });
    if (path.endsWith("/api/pending-items"))
      return answer({ assistants: [], ...list });
    if (path.includes("/state"))
      return answer({ ...list.items[0], state: "done" });
    if (path.includes("/queue"))
      return answer({ chatId: "sess_1", revision: 1, items: [] });
    if (path.includes("/answer")) return answer({ id: "iss_1" });
    if (path.includes("/models"))
      return answer([{ id: "gemini-3.8-flash-high" }]);
    if (path === "/api/attachments") return answer([shotAttachment]);
    if (path.startsWith("/api/foundry-data"))
      return answer({
        workspace: { id: "ws_1", name: "Project", deviceId: "dev_1" },
        workspaceSkills: [{ name: "code-review", description: "Review" }],
        providerHealth: [
          {
            deviceId: "dev_1",
            provider: "claude",
            officialSkills: [{ name: "debug", description: "Debug" }],
          },
        ],
        builtinSkills: [],
      });
    if (path.startsWith("/api/agent-sessions/sess_1"))
      return answer({ id: "sess_1", provider: "claude" });
    return answer({});
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Page)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return { host, root, calls };
}

const shotAttachment = {
  id: "att_1",
  name: "shot.png",
  path: ".foundry/attachments/shot.png",
  mimeType: "image/png",
  size: 3,
  kind: "image",
};

/** The composer's send button: an icon named by its label. */
const sendButton = (host) => host.querySelector('button[aria-label="Send"]');

async function typeInto(textarea, text) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(textarea, text);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const buttonNamed = (host, name) =>
  [...host.querySelectorAll("button")].find(
    (button) => button.textContent.trim() === name,
  );

async function openMenu(host, label) {
  const trigger = host.querySelector(`button[aria-label="${label}"]`);
  assert.ok(trigger, `menu ${label}`);
  await act(async () =>
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return [...document.querySelectorAll('[role="menuitem"]')].map((node) =>
    node.textContent.trim(),
  );
}

test("the global page labels where every item came from and filters by assistant", async () => {
  const list = {
    open: 3,
    assistantOpen: 0,
    bySession: { sess_a: 1, sess_b: 1, sess_none: 1 },
    assistants: [
      { id: "asst_a", name: "Work", isDefault: false },
      { id: "asst_b", name: "Home", isDefault: true },
    ],
    items: [
      item({
        id: "a",
        assistantId: "asst_a",
        assistantName: "Work",
        sessionId: "sess_a",
        sessionTitle: "Quarterly plan",
        title: "Work question",
        excerpt: "Work question",
      }),
      item({
        id: "b",
        assistantId: "asst_b",
        assistantName: "Home",
        sessionId: "sess_b",
        sessionTitle: "Trip",
        title: "Home question",
        excerpt: "Home question",
      }),
      item({
        id: "none",
        sessionId: "sess_none",
        sessionTitle: "Personal project",
        title: "Unassigned question",
        excerpt: "Unassigned question",
      }),
    ],
  };
  const { host, root } = await render(list);
  assert.equal(
    host
      .querySelector("#pending-item-a")
      .closest("section")
      .querySelector("header h2 a").textContent,
    "Quarterly plan",
  );
  assert.equal(
    host
      .querySelector("#pending-item-b")
      .closest("section")
      .querySelector("header h2 a").textContent,
    "Trip",
  );
  assert.equal(
    host
      .querySelector("#pending-item-none")
      .closest("section")
      .querySelector("header h2 a").textContent,
    "Personal project",
  );
  const selectAssistant = async (label) => {
    const trigger = host.querySelector(
      'button[aria-label^="Filter by assistant:"]',
    );
    assert.ok(trigger);
    await act(() =>
      trigger.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const chosen = [
      ...window.document.querySelectorAll("[role=menuitemradio]"),
    ].find((option) => option.textContent.trim() === label);
    assert.ok(chosen);
    await act(() => chosen.click());
    await flushRadixTimers(window);
    assert.equal(
      trigger.getAttribute("aria-label"),
      "Filter by assistant: " + label,
    );
  };
  await selectAssistant("Work");
  assert.match(host.textContent, /Work question/);
  assert.doesNotMatch(host.textContent, /Home question|Unassigned question/);
  await selectAssistant("Not assigned to an assistant");
  assert.match(host.textContent, /Unassigned question/);
  assert.doesNotMatch(host.textContent, /Work question|Home question/);
  await selectAssistant("All");
  assert.match(host.textContent, /Work question/);
  assert.match(host.textContent, /Home question/);
  assert.match(host.textContent, /Unassigned question/);
  await act(async () => root.unmount());
  host.remove();
});

const menuItem = (name) =>
  [...document.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent.trim() === name,
  );

/**
 * The name a screen reader (and getByRole) gives a button: its aria-label,
 * else its text without aria-hidden parts.
 */
function accessibleName(element) {
  if (element.hasAttribute("aria-label"))
    return element.getAttribute("aria-label").trim();
  const copy = element.cloneNode(true);
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]'))
    hidden.remove();
  return copy.textContent.trim();
}

const optionButton = (host, label) =>
  [
    ...host.querySelectorAll('input[type="radio"], input[type="checkbox"]'),
  ].find(
    (option) =>
      accessibleName(option) === label ||
      option.labels?.[0]?.textContent.trim() === label,
  );

test("a three-question call selects locally and sends all indexes in one reply", async () => {
  const questions = [
    item({
      id: "multi-0",
      questionIndex: 0,
      title: "Which draft?",
      excerpt: "Which draft?",
      options: ["First draft", "Second draft"],
    }),
    item({
      id: "multi-1",
      questionIndex: 1,
      title: "Who follows up?",
      excerpt: "Who follows up?",
    }),
    item({
      id: "multi-2",
      questionIndex: 2,
      title: "Which route?",
      excerpt: "Which route?",
      options: ["Test route"],
    }),
  ].map((question) => ({ ...question, messageId: "turn/call_multi" }));
  const { host, root, calls } = await render({
    open: 3,
    bySession: { sess_1: 3 },
    items: [...questions].reverse(),
  });
  try {
    const card = host.querySelector("article");
    assert.equal(host.querySelectorAll("article").length, 1);
    assert.equal(card.querySelectorAll("fieldset").length, 1);
    const steps = [...card.querySelectorAll('[role="tab"]')];
    assert.equal(steps.length, 3);
    const posted = () =>
      calls.filter(
        (call) => call.method === "POST" && call.path.endsWith("/queue"),
      );
    assert.equal(buttonNamed(card, "Submit 3 answers"), undefined);
    const first = optionButton(card, "First draft");
    assert.equal(first.type, "radio");
    await act(async () => first.click());
    assert.equal(first.checked, true);
    assert.match(steps[0].textContent, /Answered/);
    await act(async () => optionButton(card, "Second draft").click());
    assert.equal(first.checked, false);
    await act(async () => buttonNamed(card, "Next question").click());
    const field = card.querySelector("textarea");
    assert.equal(field.getAttribute("aria-label"), "Answer to question 2");
    assert.ok(field.classList.contains("fdy-field-boxed"));
    assert.ok(field.classList.contains("field-sizing-content"));
    await typeInto(field, "The weekend lead");
    await act(async () => steps[2].click());
    const send = buttonNamed(card, "Submit 3 answers");
    assert.ok(send.disabled);
    await act(async () => optionButton(card, "Test route").click());
    assert.equal(send.disabled, false);
    assert.equal(posted().length, 0);
    await act(async () => send.click());
    assert.equal(posted().length, 1);
    assert.deepEqual(
      parseAgentQuestionReply(posted()[0].body.text).map(
        ({ itemId, index, answer }) => [itemId, index, answer],
      ),
      [
        ["call_multi", 0, "Second draft"],
        ["call_multi", 1, "The weekend lead"],
        ["call_multi", 2, "Test route"],
      ],
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a lone unanswered question submits its original index", async () => {
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      item({
        messageId: "turn/call_multi",
        questionIndex: 2,
        options: ["Use test route"],
      }),
    ],
  });
  try {
    assert.equal(host.querySelector('[role="tablist"]'), null);
    const option = optionButton(host, "Use test route");
    await act(async () => option.click());
    assert.equal(
      calls.some((call) => call.path.endsWith("/queue")),
      false,
    );
    await act(async () => buttonNamed(host, "Send").click());
    const sent = calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/queue"),
    );
    assert.ok(sent);
    const [reply] = parseAgentQuestionReply(sent.body.text);
    assert.equal(reply.index, 2);
    assert.equal(reply.answer, "Use test route");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("the recommended radio uses its option label as the accessible name", async () => {
  const list = {
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      item({
        source: "assistant_question",
        title: "Which test file should I use?",
        excerpt: "Which test file should I use?",
        options: ["a.txt", "b.txt"],
        recommendation: "a.txt",
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  const first = optionButton(host, "a.txt");
  const second = optionButton(host, "b.txt");
  assert.ok(first, host.innerHTML);
  assert.ok(second, host.innerHTML);
  for (const option of [first, second]) {
    assert.equal(option.tagName, "INPUT");
    assert.equal(option.type, "radio");
    assert.ok(option.getAttribute("aria-label"));
    assert.equal(option.hasAttribute("tabindex"), false);
  }
  // The recommended option says so as its description, not inside its name.
  assert.equal(second.hasAttribute("aria-describedby"), false);
  const described = host.ownerDocument.getElementById(
    first.getAttribute("aria-describedby"),
  );
  assert.equal(described?.textContent, "Recommended");
  assert.match(first.parentElement.textContent, /Recommended/);
  await act(async () => second.click());
  await act(async () => buttonNamed(host, "Send").click());
  const answered = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_1/answer"),
  );
  assert.ok(answered, JSON.stringify(calls));
  assert.equal(answered.method, "POST");
  assert.equal(answered.body.text, "b.txt");
  await act(async () => root.unmount());
  host.remove();
});

test("the page shows an item in its own words and replies into its chat", async () => {
  const list = {
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      item({
        options: ["Alpha (Recommended)", "Run them too"],
        recommendation: "Alpha (Recommended)",
        context: "I checked the nine rows.",
        questionDetails: {
          header: "Closed rows",
          descriptions: [
            "Preserve the earlier results.",
            "Replace the earlier results.",
          ],
        },
        occurrences: 2,
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  assert.match(host.textContent, /Open · 1/);
  assert.equal(
    host.querySelector(".fdy-pending-item-title").textContent,
    "Closed rows",
  );
  const ask = host.querySelector(".fdy-pending-question-ask");
  const choices = optionButton(host, "Alpha").closest("fieldset");
  const background = host.querySelector(".fdy-pending-question-background");
  assert.equal(ask.textContent, "Keep the closed rows blocked?");
  assert.ok(
    ask.compareDocumentPosition(choices) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.ok(
    choices.compareDocumentPosition(background) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.equal(background.textContent, "I checked the nine rows.");
  assert.match(host.textContent, /Seen 2 times/);
  // One recommended mark: the tag, not the Agent's own suffix as well.
  assert.equal(
    host.querySelectorAll(".fdy-pending-item-recommended").length,
    1,
  );
  const recommended = optionButton(host, "Alpha");
  const [badge, description] = recommended
    .getAttribute("aria-describedby")
    .split(" ")
    .map((id) => host.ownerDocument.getElementById(id));
  assert.match(badge.parentElement.textContent, /^Alpha Recommended$/);
  assert.equal(description.textContent, "Preserve the earlier results.");
  assert.equal(buttonNamed(host, "Done"), undefined);
  assert.equal(buttonNamed(host, "Abandon"), undefined);
  assert.equal(buttonNamed(host, "Not for me"), undefined);
  assert.equal(buttonNamed(host, "Open message"), undefined);
  assert.ok(host.querySelector('input[value="other"]'));
  await act(async () => optionButton(host, "Run them too").click());
  await act(async () => buttonNamed(host, "Send").click());
  const sent = calls.find((call) =>
    call.path.includes("/api/chats/sess_1/queue"),
  );
  assert.ok(sent, JSON.stringify(calls));
  assert.equal(sent.method, "POST");
  assert.equal(sent.body.steer, true);
  assert.equal(
    sent.body.text,
    "> Keep the closed rows blocked?\n\nRun them too",
  );
  const menu = await openMenu(host, "More for “Closed rows”");
  assert.deepEqual(menu, [
    "Open message",
    "Mark handled without answering",
    "Drop this request",
    "Mark as someone else’s decision",
  ]);
  await act(async () => menuItem("Drop this request").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const state = calls.find((call) =>
    call.path.includes("/api/pending-items/pnd_1/state"),
  );
  assert.deepEqual(state.body, { state: "abandoned" });
  await act(async () => root.unmount());
  host.remove();
});

test("each reply box says where its reply really goes", () => {
  assert.equal(
    pendingReplyHintKey({ source: "question", sessionId: "sess_1" }),
    "item.replyHint",
  );
  assert.equal(
    pendingReplyHintKey({
      source: "issue_question",
      issueId: "iss_1",
      eventId: "evt_1",
    }),
    "item.issueReplyHint",
  );
  assert.equal(
    pendingReplyHintKey({
      source: "assistant_question",
      sessionId: "sess_home",
    }),
    "item.assistantReplyHint",
  );
  assert.equal(
    pendingReplyHintKey({ source: "item_wait" }),
    "item.itemReplyHint",
  );
});

test("an item waiting on the person is answered from its card through its own answer route", async () => {
  const waiting = item({
    id: "pnd_w",
    source: "item_wait",
    sessionId: undefined,
    sessionTitle: undefined,
    assistantId: "asst_1",
    assistantName: "Ada",
    itemId: "pai_1",
    itemText: "Rerun the batch",
    context: "Rerun the batch",
    title: "Batch A (17) or batch B (9)?",
    excerpt: "Batch A (17) or batch B (9)?",
  });
  const { host, root, calls } = await render({
    open: 1,
    bySession: {},
    items: [waiting],
  });
  // It belongs to its item, not to an untitled chat.
  assert.match(host.textContent, /Item: Rerun the batch/);
  assert.doesNotMatch(host.textContent, /Untitled/);
  // Reply is its action; nothing offers a message it does not have.
  assert.equal(buttonNamed(host, "Open message"), undefined);
  const reply = buttonNamed(host, "Reply");
  assert.ok(reply, host.innerHTML);
  await act(async () => reply.click());
  const textarea = host.querySelector("textarea");
  assert.ok(textarea, "the reply box");
  // The box says where the answer really goes: not a chat it does not have.
  const hint = host.ownerDocument.getElementById(
    textarea.getAttribute("aria-describedby"),
  );
  assert.match(
    hint?.textContent ?? host.textContent,
    /session following this item .* recorded on the item's timeline/,
  );
  assert.doesNotMatch(host.textContent, /Sent to the chat as your message/);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(textarea, "Batch A");
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => sendButton(host).click());
  const answered = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_w/answer"),
  );
  assert.ok(answered, JSON.stringify(calls));
  assert.equal(answered.method, "POST");
  assert.equal(answered.body.text, "Batch A");
  assert.equal(
    calls.some((call) => call.path.includes("/queue")),
    false,
  );
  // Its menu opens the item itself.
  const menu = await openMenu(host, "More for “Batch A (17) or batch B (9)?”");
  assert.ok(menu.includes("Open item"), JSON.stringify(menu));
  assert.equal(menu.includes("Open message"), false);
  await act(async () => root.unmount());
  host.remove();
});

test("a person can close an item as not needed without a confirmation", async () => {
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [item({ id: "not_for_me" })],
  });
  await openMenu(host, "More for “Decision requested”");
  const action = menuItem("Mark as someone else’s decision");
  assert.ok(action);
  await act(async () => action.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const state = calls.find((call) =>
    call.path.includes("/api/pending-items/not_for_me/state"),
  );
  assert.deepEqual(state?.body, { state: "dismissed" });
  await act(async () => root.unmount());
  host.remove();
});

test("while Issues are hidden their items are not listed or counted", async (t) => {
  if (issuesEnabled)
    return t.skip("Issues are shown (src/lib/feature-flags.ts)");
  const list = {
    open: 2,
    bySession: { sess_1: 1 },
    items: [
      item({ id: "chat" }),
      item({
        id: "issue",
        source: "issue_question",
        issueId: "iss_1",
        title: "Ship it",
      }),
    ],
  };
  const { host, root } = await render(list);
  assert.doesNotMatch(host.textContent, /Ship it|Issue question/);
  assert.match(host.textContent, /Open · 1/);
  await act(async () => root.unmount());
  host.remove();
});

test("an Issue's question is answered on the Issue, not in a chat", async (t) => {
  if (!issuesEnabled)
    return t.skip("Issues are hidden (src/lib/feature-flags.ts)");
  const list = {
    open: 1,
    bySession: {},
    items: [
      item({
        source: "issue_question",
        issueId: "iss_1",
        eventId: "question_1",
        rule: "permission",
        title: "Ship it",
        excerpt: "May I deploy?",
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  assert.match(host.textContent, /May I deploy\?/);
  await act(async () => buttonNamed(host, "Reply…").click());
  const textarea = host.querySelector("textarea");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(textarea, "Yes");
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => sendButton(host).click());
  const answered = calls.find((call) =>
    call.path.includes("/api/issues/iss_1/answer"),
  );
  assert.deepEqual(answered?.body, { questionId: "question_1", answer: "Yes" });
  assert.equal(
    calls.some((call) => call.path.includes("/queue")),
    false,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a failed turn leads with what happened and its fix; the raw error waits in the menu", async () => {
  const error =
    "You've hit your weekly limit · resets Nov 6, 2pm (America/Toronto)";
  const list = {
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      item({
        source: "turn_failed",
        title: error,
        excerpt: error,
        occurrences: 3,
      }),
    ],
  };
  const { host, root } = await render(list);
  assert.equal(
    host.querySelector(".fdy-pending-item-title").textContent,
    "Usage limit reached",
  );
  assert.match(
    host.querySelector(".fdy-pending-item-fix").textContent,
    /Resets Nov 6, 2pm \(America\/Toronto\)\./,
  );
  assert.equal(host.querySelector(".fdy-badge").textContent, "Failed");
  assert.match(host.textContent, /Seen 3 times/);
  assert.doesNotMatch(host.textContent, /weekly limit/);
  assert.ok(buttonNamed(host, "Fix in chat"));
  assert.ok(buttonNamed(host, "Reply"));
  const menu = await openMenu(host, "More for “Usage limit reached”");
  assert.deepEqual(menu, ["Show the error"]);
  await act(async () => menuItem("Show the error").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.match(
    host.querySelector(".fdy-pending-item-shown").textContent,
    /weekly limit/,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("with nothing pending the page says so", async () => {
  const { host, root } = await render({ open: 0, bySession: {}, items: [] });
  assert.match(host.textContent, /Nothing waits for you/);
  await act(async () => root.unmount());
  host.remove();
});

test("the open chat pins what it waits for above its composer, and opens into the items", async () => {
  const { PendingChatBarView: PendingChatBar } =
    await import("../src/features/pending/pending-chat-bar.tsx");
  const pending = {
    list: {
      open: 2,
      bySession: { sess_1: 2 },
      items: [
        item({
          id: "a",
          title: "Keep the closed rows blocked?",
          itemId: "pai_export",
          itemText: "Review the export",
        }),
        item({ id: "b", title: "Ship on Friday?", excerpt: "Ship on Friday?" }),
        item({ id: "c", sessionId: "sess_2", title: "Elsewhere?" }),
        item({ id: "d", state: "done", title: "Already done?" }),
      ],
    },
    changeState: async () => undefined,
    reply: async () => undefined,
    refresh: () => undefined,
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(PendingChatBar, { pending, sessionId: "sess_1" }),
    ),
  );
  const bar = host.querySelector("section");
  assert.match(bar.textContent, /Waiting on you · 2/);
  assert.match(bar.textContent, /Keep the closed rows blocked\?/);
  assert.doesNotMatch(bar.textContent, /Ship on Friday\?/);
  const toggle = bar.querySelector("button[aria-expanded]");
  await act(async () => toggle.click());
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  // Open, it shows one item at a time, compact, and steps to the next.
  assert.equal(bar.querySelectorAll("article").length, 1);
  assert.equal(bar.querySelector('a[href^="/chats/"]'), null);
  assert.equal(
    bar.querySelector('a[href="/items/pai_export"]').textContent,
    "Item Review the export",
  );
  assert.match(bar.textContent, /1 of 2/);
  assert.match(bar.textContent, /Keep the closed rows blocked\?/);
  assert.equal(
    bar.querySelector('button[aria-label="Previous item"]').disabled,
    true,
  );
  await act(async () =>
    bar.querySelector('button[aria-label="Next item"]').click(),
  );
  assert.match(bar.textContent, /2 of 2/);
  assert.match(bar.textContent, /Ship on Friday\?/);
  assert.doesNotMatch(bar.textContent, /Elsewhere\?|Already done\?/);
  // A chat with nothing open shows nothing.
  await act(async () =>
    root.render(
      createElement(PendingChatBar, { pending, sessionId: "sess_9" }),
    ),
  );
  assert.equal(host.querySelector("section"), null);
  await act(async () => root.unmount());
  host.remove();
});

test("an account or a device's sign-in waits in its own group and opens its Connectors tab", async () => {
  const list = {
    open: 2,
    bySession: {},
    items: [
      item({
        id: "acct",
        source: "account",
        rule: "feishu",
        workspaceId: "",
        workspaceName: "",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "Alice Feishu",
        excerpt: "refresh_token_expired",
      }),
      item({
        id: "conn",
        source: "connector",
        rule: "gh",
        workspaceId: "",
        workspaceName: "",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "GitHub CLI · byte-dev",
        excerpt: "alice",
      }),
    ],
  };
  const { host, root } = await render(list);
  const group = host.querySelector(
    'section[aria-label*="Your accounts and devices"]',
  );
  assert.ok(group, host.textContent);
  assert.match(group.textContent, /Authorize Alice Feishu again/);
  assert.match(group.textContent, /Sign in again: GitHub CLI · byte-dev/);
  // Its words are the headline; the status code is not shown as an excerpt.
  assert.doesNotMatch(group.textContent, /refresh_token_expired/);
  assert.equal(buttonNamed(group, "Open chat"), undefined);
  assert.equal(buttonNamed(group, "Reply"), undefined);
  const open = [...group.querySelectorAll("button")].filter((button) =>
    /Open Connectors/.test(button.textContent),
  );
  assert.equal(open.length, 2);
  await act(async () => open[1].click());
  assert.match(window.location.pathname, /\/connectors\/gh$/);
  await act(async () => root.unmount());
  host.remove();
});

test("a newer CLI's missing permissions and a rolled-back bundle update are the person's own items (DEV-154)", async () => {
  const list = {
    open: 2,
    bySession: {},
    items: [
      item({
        id: "scopes",
        source: "account",
        rule: "feishu",
        eventId: "account-scopes:fs-account|feishu-cli v1.44.0",
        workspaceId: "",
        workspaceName: "",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "Alice Feishu",
        context: "feishu-cli v1.44.0",
        excerpt: "slides:presentation:screenshot task:section:read",
      }),
      item({
        id: "bundle",
        source: "bundle_update",
        rule: "rolled_back",
        workspaceId: "",
        workspaceName: "",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "feishu-cli v1.44.0",
        excerpt: "the check on the canary sg-chaos failed: auth status",
      }),
      item({
        id: "bundle-failed",
        source: "bundle_update",
        rule: "failed",
        workspaceId: "",
        workspaceName: "",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "@playwright/cli 0.1.23",
        excerpt:
          "installing on the canary sg-chaos failed: download failed: 504",
      }),
    ],
  };
  const { host, root } = await render(list);
  const group = host.querySelector(
    'section[aria-label*="Your accounts and devices"]',
  );
  assert.ok(group, host.textContent);
  assert.match(
    group.textContent,
    /Authorize Alice Feishu again: feishu-cli v1\.44\.0 needs 2 more permissions/,
  );
  assert.match(group.textContent, /Update rolled back: feishu-cli v1\.44\.0/);
  assert.match(
    group.textContent,
    /Update not installed: @playwright\/cli 0\.1\.23/,
  );
  // The rollback says why; the scope list waits for the re-authorization.
  assert.match(group.textContent, /the check on the canary sg-chaos failed/);
  assert.doesNotMatch(group.textContent, /slides:presentation:screenshot/);
  const library = [...group.querySelectorAll("button")].find((button) =>
    /Open Skill Library/.test(button.textContent),
  );
  assert.ok(library, group.textContent);
  await act(async () => library.click());
  assert.match(window.location.pathname, /library/);
  const connectors = [...group.querySelectorAll("button")].find((button) =>
    /Open Connectors/.test(button.textContent),
  );
  await act(async () => connectors.click());
  assert.match(window.location.pathname, /\/connectors\/feishu$/);
  await act(async () => root.unmount());
  host.remove();
});

test("one list: what the assistant handles waits apart, what came to the person says why (§h)", async () => {
  const list = {
    open: 3,
    assistantOpen: 1,
    bySession: { sess_1: 1, sess_2: 1, sess_4: 1 },
    items: [
      item({
        id: "theirs",
        sessionId: "sess_1",
        title: "Which colour for the header?",
        excerpt: "Which colour for the header?",
        handler: "person",
        note: "The helper needs your pick of colour before it goes on.",
        handedReason: "assistant",
      }),
      item({
        id: "offline",
        sessionId: "sess_2",
        sessionTitle: "Export",
        source: "turn_failed",
        title: "provider error",
        excerpt: "provider error",
        handler: "person",
        handedReason: "assistant_offline",
      }),
      item({
        id: "yours",
        sessionId: "sess_3",
        sessionTitle: "Helper",
        source: "helper_stuck",
        title: "Cannot reach its model service",
        excerpt: "Cannot reach its model service",
        handler: "assistant",
      }),
      item({
        id: "timed-out",
        sessionId: "sess_4",
        sessionTitle: "Weekly report",
        title: "Choose the report format",
        excerpt: "Choose the report format",
        handler: "person",
        handedReason: "assistant_timeout",
        outcome: "escalated_timeout",
      }),
    ],
  };
  const { host, root } = await render(list);
  assert.match(host.textContent, /Needs you/);
  assert.match(
    host.textContent,
    /BackgroundThe helper needs your pick of colour/,
  );
  assert.match(
    host.textContent,
    /its computer is offline, so this came to you/,
  );
  assert.match(
    host.textContent,
    /The assistant didn't handle it within 10 minutes/,
  );
  const timedOut = [...host.querySelectorAll("article")].find((article) =>
    article.textContent.includes("Choose the report format"),
  );
  assert.ok(timedOut);
  assert.equal(
    timedOut.querySelector(".fdy-pending-item-reason").textContent,
    "The assistant didn't handle it within 10 minutes",
  );
  assert.doesNotMatch(timedOut.textContent, /Your assistant:/);
  // The assistant's own item is not in the person's groups.
  const disclosure = host.querySelector("details");
  assert.ok(disclosure, "assistant group");
  assert.match(
    disclosure.querySelector("summary").textContent,
    /Your assistant is handling · 1/,
  );
  const groups = [...host.querySelectorAll("section")].filter(
    (section) => !disclosure.contains(section) && !section.contains(disclosure),
  );
  assert.ok(groups.length >= 2, "the person's groups");
  assert.ok(
    groups.every(
      (section) => !/Cannot reach its model/.test(section.textContent),
    ),
  );
  // Shown, not acted on: no reply, done or dismiss for the assistant's item.
  const yours = [...disclosure.querySelectorAll("article")];
  assert.equal(yours.length, 1);
  assert.equal(
    [...yours[0].querySelectorAll("button")].some((b) =>
      /Reply|Fix in chat/.test(b.textContent),
    ),
    false,
  );
  // Counts are the person's.
  const { pendingForSession } =
    await import("../src/features/pending/pending-model.ts");
  assert.equal(pendingForSession(list.items, "sess_3").length, 0);
  await act(async () => root.unmount());
  host.remove();
});

test("every relative time on a Needs you card is compact, with the full time in its tooltip", async () => {
  const hour = 3_600_000;
  const at = (hours) =>
    new Date(Date.now() - hours * hour - 60_000).toISOString();
  const resolved = { state: "done", resolvedAt: at(8), updatedAt: at(8) };
  const sources = ["question", "notice", "assistant_inbox", "connector_write"];
  const { host, root } = await render({
    open: 0,
    bySession: {},
    items: sources.map((source) =>
      item({
        id: source,
        source,
        createdAt: at(30),
        ...resolved,
        ...(source === "question"
          ? { questions: [{ header: "Office", title: "Which office?" }] }
          : {}),
        ...(source === "connector_write"
          ? {
              connectorWrite: {
                proposalId: "p",
                action: "write",
                accountName: "OpenLark",
                text: "",
              },
            }
          : {}),
      }),
    ),
  });
  try {
    const resolvedTab = [...host.querySelectorAll('[role="radio"]')].find(
      (tab) => tab.textContent.startsWith("Resolved"),
    );
    assert.ok(resolvedTab, "the Resolved tab");
    await act(async () => resolvedTab.click());
    for (const source of sources) {
      const times = [
        ...host.querySelectorAll(`#${pendingItemDomId(source)} time`),
      ];
      assert.ok(times.length > 0, source);
      for (const time of times) {
        assert.doesNotMatch(time.textContent, /\bago\b|yesterday/, source);
        assert.ok(time.getAttribute("title"), source);
      }
      assert.ok(
        times.some((time) =>
          /(Done|Replied) 8h$/.test(time.textContent.trim()),
        ),
        `${source}: ${times.map((time) => time.textContent)}`,
      );
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("Needs you groups link to the shared source and cards link to their other sources", async () => {
  const itemText = "Renew the passport before the October trip";
  const sessionTitle = "Compare appointment dates at every nearby office";
  const linked = {
    itemId: "pai_passport",
    itemText,
    sessionTitle,
    sessionWorkspaceId: "ws_source",
  };
  const ask = item({
    id: "ask",
    ...linked,
    source: "assistant_question",
    conversationAssistant: { id: "asst_1", name: "Ada", isDefault: true },
    questions: [{ header: "Appointment", title: "Which office?" }],
  });
  const handover = item({
    ...linked,
    id: "handover",
    sessionId: "sess_helper",
    handedReason: "assistant",
  });
  const { host, root } = await render({
    open: 8,
    bySession: {},
    items: [
      ask,
      handover,
      item({
        id: "native",
        sessionId: "sess_person",
        sessionWorkspaceId: "ws_person",
      }),
      item({
        ...linked,
        id: "with-target",
        source: "assistant_question",
        itemId: undefined,
        questions: [{ title: "Which office?" }],
      }),
      item({
        ...linked,
        id: "wait",
        source: "item_wait",
        sessionId: undefined,
      }),
      ...["notice", "assistant_inbox", "connector_write"].map((source) =>
        item({ ...linked, id: source, source }),
      ),
      item({
        ...linked,
        id: "history",
        state: "done",
        resolvedAt: new Date().toISOString(),
      }),
    ],
  });
  const linksFor = (id) =>
    [
      ...host
        .querySelector(`#${pendingItemDomId(id)} article`)
        .querySelectorAll("a"),
    ].map((link) => [link.textContent, link.getAttribute("href"), link.title]);
  const groupLink = (id) => {
    const link = host
      .querySelector(`#${pendingItemDomId(id)}`)
      .closest("section")
      .querySelector("header h2 a");
    return [link.textContent, link.getAttribute("href"), link.title];
  };
  const itemLink = [`Item ${itemText}`, "/items/pai_passport", itemText];
  const chatLink = (sessionId) => [
    `Conversation ${sessionTitle}`,
    `/chats/${sessionId}?workspace=ws_source`,
    sessionTitle,
  ];
  try {
    for (const id of ["notice", "assistant_inbox", "connector_write"]) {
      assert.deepEqual(linksFor(id), [itemLink, chatLink("sess_1")], id);
    }
    assert.deepEqual(groupLink("ask"), [
      `Item: ${itemText}`,
      "/items/pai_passport",
      `Item: ${itemText}`,
    ]);
    assert.deepEqual(groupLink("ask"), groupLink("wait"));
    assert.deepEqual(linksFor("ask"), [
      [
        `From ${sessionTitle}`,
        "/chats/sess_1?workspace=ws_source",
        sessionTitle,
      ],
    ]);
    assert.deepEqual(linksFor("wait"), []);
    assert.deepEqual(groupLink("handover"), [
      sessionTitle,
      "/chats/sess_helper?workspace=ws_source",
      sessionTitle,
    ]);
    assert.deepEqual(linksFor("handover"), [itemLink]);
    assert.deepEqual(groupLink("with-target"), [
      sessionTitle,
      "/chats/sess_1?workspace=ws_source",
      sessionTitle,
    ]);
    assert.deepEqual(linksFor("with-target"), []);
    assert.ok(
      host.querySelector(`#${pendingItemDomId("with-target")} article time`),
      "a question grouped under its conversation still shows its age",
    );
    assert.deepEqual(groupLink("native"), [
      "Fix the export",
      "/chats/sess_person?workspace=ws_person",
      "Fix the export",
    ]);
    assert.deepEqual(linksFor("native"), []);
    const heading = host.querySelector(
      `#${pendingItemDomId("ask")} .fdy-pending-item-title`,
    );
    assert.equal(heading.textContent, "Appointment");
    const card = heading.closest("article");
    assert.equal(card.textContent.match(/Appointment/g)?.length, 1);
    assert.match(card.querySelector("fieldset").textContent, /Which office\?/);
    const source = [...card.querySelectorAll("a")].find((link) =>
      link.textContent.includes("Compare appointment dates"),
    );
    assertBefore(heading, source);
    assertBefore(source, card.querySelector("fieldset"));
    await act(async () => buttonNamed(host, "Resolved · 7 days").click());
    assert.deepEqual(linksFor("history"), [itemLink]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

const inboxItem = (fields) =>
  item({
    id: "pnd_inbox_1",
    source: "assistant_inbox",
    sessionId: undefined,
    sessionTitle: undefined,
    assistantId: "asst_1",
    assistantName: "Ada",
    key: "inbox:ibx_1",
    title: "Draft the Q3 notes",
    excerpt: "Draft the Q3 notes",
    ...fields,
  });

test("an unprocessed message groups under its assistant and says why in one line", () => {
  const t = i18n.getFixedT("en", "pending");
  const failed = inboxItem({
    sessionId: "sess_1",
    failureCategory: "rate_limited",
    context: "429 too many requests",
  });
  const waiting = inboxItem({
    id: "pnd_inbox_2",
    key: "inbox:ibx_2",
    title: "Send the invoice",
    rule: "device_offline",
  });
  const groups = groupPendingItems(
    [failed, waiting],
    "open",
    "Untitled",
    "Personal",
    "Default assistant",
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Ada");
  assert.equal(groups[0].items.length, 2);
  // Its actions are its own: retry, not-process and the attempt.
  assert.equal(pendingPrimary(failed), "none");
  assert.equal(
    pendingInboxReason(failed, t),
    "too many model requests; try again shortly",
  );
  assert.equal(
    pendingInboxReason(waiting, t),
    "saved; waiting for the computer",
  );
  const now = new Date("2026-11-16T00:00:00Z");
  assert.equal(
    pendingInboxReason(
      inboxItem({
        failureCategory: "quota_exhausted",
        failureResetAt: "2026-11-15T00:00:00Z",
      }),
      t,
      now,
    ),
    "the model quota should be back; you can retry",
  );
});

function assertBefore(first, second) {
  assert.ok(first && second);
  assert.ok(
    first.compareDocumentPosition(second) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

test("an unprocessed message's item: retry, not-process and the attempt in one row, the error behind Details", async () => {
  const list = {
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      inboxItem({
        sessionId: "sess_1",
        failureCategory: "rate_limited",
        title: "Draft the **Q3 notes**",
        excerpt: "Draft the **Q3 notes**",
        context: "429 too many requests",
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  const card = host.querySelector('[data-source="assistant_inbox"]');
  assert.ok(card, host.innerHTML);
  assert.equal(
    card.querySelector(".fdy-pending-item-title").textContent,
    "The assistant could not process this message",
  );
  assert.ok(card.querySelector(".fdy-badge"));
  const quote = card.querySelector("blockquote");
  assert.equal(
    quote?.querySelector('strong, [data-streamdown="strong"]')?.textContent,
    "Q3 notes",
  );
  assert.doesNotMatch(card.textContent, /\*\*|Assistant · Ada/);
  assert.match(card.textContent, /too many model requests; try again shortly/);
  assert.ok(buttonNamed(card, "Retry"));
  assert.ok(buttonNamed(card, "Don't process"));
  assert.ok(buttonNamed(card, "Open the last attempt"));
  // The error sits in a disclosure, never among the action buttons.
  const details = card.querySelector("details");
  assert.ok(details);
  assert.equal(details.contains(buttonNamed(card, "Retry")), false);
  assert.match(details.textContent, /429 too many requests/);
  assert.equal(details.open, false);
  assertBefore(details, buttonNamed(card, "Retry"));
  assertBefore(buttonNamed(card, "Retry"), card.querySelector("time"));
  await act(async () => buttonNamed(card, "Retry").click());
  const retried = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_inbox_1/retry"),
  );
  assert.ok(retried, JSON.stringify(calls));
  assert.equal(retried.method, "POST");
  assert.match(retried.body.requestId, /^[0-9a-f-]{36}$/);
  await act(async () => buttonNamed(card, "Don't process").click());
  const dismissed = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_inbox_1/state"),
  );
  assert.deepEqual(dismissed.body, { state: "dismissed" });
  await act(async () => root.unmount());
  host.remove();
});

test("a connector write says what would be written where, and allows exactly it", async () => {
  const list = {
    open: 1,
    bySession: {},
    items: [
      item({
        id: "pnd_write_1",
        source: "connector_write",
        assistantId: "asst_1",
        assistantName: "Ada",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "OpenLark",
        excerpt: "hello",
        createdAt: "2026-11-17T04:51:47Z",
        connectorWrite: {
          proposalId: "p_1",
          action: "message",
          accountName: "OpenLark",
          targetType: "conversation",
          targetId: "oc_other",
          targetName: "Gao Yibin",
          text: "hello",
          channelName: "OpenLark",
          conversationKind: "self",
          conversationName: "Me",
        },
      }),
      item({
        id: "pnd_write_2",
        source: "connector_write",
        assistantId: "asst_1",
        assistantName: "Ada",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "OpenLark",
        excerpt: "",
        createdAt: "2026-11-17T05:00:00Z",
        connectorWrite: {
          proposalId: "p_2",
          action: "write",
          accountName: "OpenLark",
          operation: "新建云文档",
          expiresAt: "2099-01-01T00:00:00Z",
          preview: [
            "docType: docx",
            "title: DEV-265 授权测试（可删）",
            "url: https://docs.example.com/docx/test-document-12345678",
          ],
          body: '{\n  "docType": "docx",\n  "title": "DEV-265 授权测试（可删）"\n}',
          text: "",
        },
      }),
      item({
        id: "pnd_write_3",
        source: "connector_write",
        assistantId: "asst_1",
        assistantName: "Ada",
        sessionId: undefined,
        sessionTitle: undefined,
        title: "OpenLark",
        excerpt: "",
        createdAt: "2026-11-17T05:10:00Z",
        connectorWrite: {
          proposalId: "p_3",
          action: "write",
          accountName: "OpenLark",
          targetType: "conversation",
          targetId: "oc_missing",
          text: "",
        },
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  serverAnswering(list, calls, {});
  const card = host.querySelector('[data-source="connector_write"]');
  assert.ok(card, host.innerHTML);
  assert.match(card.textContent, /Allow this write\?/);
  assert.match(
    card.textContent,
    /Operation Send a message.*Target Gao Yibin.*Account OpenLark/,
  );
  assert.match(card.textContent, /from \/ai in OpenLark self chat/);
  assert.doesNotMatch(card.textContent, /oc_other/);
  assert.match(card.textContent, /hello/);
  const cards = [...host.querySelectorAll('[data-source="connector_write"]')];
  assert.equal(cards.length, 3, host.innerHTML);
  // A generic write names the operation, previews its body, and keeps the
  // full JSON behind a disclosure.
  assert.match(cards[1].textContent, /Operation 新建云文档/);
  const details = cards[1].querySelector("details");
  assert.ok(details, cards[1].innerHTML);
  assert.match(details.textContent, /"title": "DEV-265 授权测试（可删）"/);
  assert.match(cards[0].querySelector("time").textContent, /requested/);
  assert.match(cards[1].querySelector("time").textContent, /expires/);
  assert.equal(
    cards[1].querySelector("time").getAttribute("datetime"),
    "2099-01-01T00:00:00Z",
  );
  const target = cards[1].querySelector('a[href^="https://docs.example.com"]');
  assert.ok(target);
  assert.equal(
    target.title,
    "https://docs.example.com/docx/test-document-12345678",
  );
  assert.equal(target.textContent, "docs.example.com/docx/…12345678");
  assert.equal(details.open, false);
  assertBefore(details, buttonNamed(cards[1], "Allow"));
  assertBefore(buttonNamed(cards[1], "Allow"), cards[1].querySelector("time"));
  assert.doesNotMatch(cards[1].textContent, /Assistant · Ada/);
  assert.match(
    cards[2].textContent,
    /Target unknown conversation \(oc_missing\)/,
  );
  assert.ok(buttonNamed(card, "Allow"));
  assert.ok(buttonNamed(card, "Don't allow"));
  assert.ok(
    buttonNamed(card, "Allow").classList.contains("fdy-button-primary"),
    "a write's Allow is primary, like every approval's positive action",
  );
  await act(async () => buttonNamed(card, "Allow").click());
  const decided = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_write_1/decide"),
  );
  assert.ok(decided, JSON.stringify(calls));
  assert.equal(decided.method, "POST");
  assert.deepEqual(decided.body, { allow: true });
  // The answer stays on the card as what became of the write; the buttons go.
  assert.match(card.textContent, /Allowed — the assistant will resend it/);
  assert.equal(buttonNamed(card, "Allow"), undefined);
  await act(async () => buttonNamed(cards[2], "Don't allow").click());
  const declined = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_write_3/decide"),
  );
  assert.deepEqual(declined.body, { allow: false });
  await act(async () => root.unmount());
  host.remove();
});

test("an unprocessed message's time is when it was sent, not when its item was recorded", async () => {
  const list = {
    open: 1,
    bySession: {},
    items: [
      inboxItem({
        sessionId: undefined,
        createdAt: "2026-11-16T09:00:00Z",
        messageAt: "2026-11-16T08:12:00Z",
        rule: "device_offline",
      }),
    ],
  };
  const { host, root } = await render(list);
  const time = host.querySelector('[data-source="assistant_inbox"] time');
  assert.ok(time, host.innerHTML);
  assert.equal(time.getAttribute("datetime"), "2026-11-16T08:12:00Z");
  await act(async () => root.unmount());
  host.remove();
});

test("a refused retry says why in the person's words, never the server's sentence", async () => {
  const list = {
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      inboxItem({
        sessionId: "sess_1",
        failureCategory: "rate_limited",
        context: "429 too many requests",
      }),
    ],
  };
  const { host, root } = await render(list);
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init) =>
    String(url).includes("/api/pending-items/pnd_inbox_1/retry")
      ? answer(
          {
            code: "inbox_retry_not_settled",
            error: "the last attempt is not confirmed finished yet",
          },
          409,
        )
      : previous(url, init);
  const card = host.querySelector('[data-source="assistant_inbox"]');
  await act(async () => buttonNamed(card, "Retry").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  globalThis.fetch = previous;
  assert.match(
    card.textContent,
    /The last attempt is still finishing on the computer\. Try again in a moment\./,
  );
  assert.doesNotMatch(card.textContent, /not confirmed finished yet/);
  await act(async () => root.unmount());
  host.remove();
});

test("a notice is a short row the person can open or dismiss", async () => {
  const notice = item({
    id: "pnd_notice_1",
    source: "notice",
    title: "The image did not make it into the thread",
    excerpt: "The image did not make it into the thread.",
    note: "The image did not make it into the thread.",
  });
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [notice],
  });
  const card = host.querySelector('[data-source="notice"]');
  assert.ok(card, "the notice has its own row");
  assert.match(card.textContent, /The image did not make it into the thread\./);
  assert.ok(buttonNamed(card, "Open message"), "it links to the conversation");
  const got = buttonNamed(card, "Got it");
  assert.ok(got, "it can be dismissed");
  assert.ok(card.querySelector(".fdy-badge"));
  assertBefore(
    card.querySelector(".fdy-pending-item-title"),
    card.querySelector("a"),
  );
  assertBefore(got, card.querySelector("time"));
  await act(async () => got.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(
    calls.some(
      (call) =>
        call.path.includes("/state") && call.body?.state === "dismissed",
    ),
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a question shows the assistant’s hand-over note in its background preview", async () => {
  const note =
    "The export needs your pick of colour for the header: three palettes pass the contrast check, and the helper waits at the next step until you choose one, then finishes the report.";
  const handed = item({
    id: "handed-note",
    sessionId: "sess_1",
    title: "Which colour for the header?",
    excerpt: "Which colour for the header?",
    handler: "person",
    handedReason: "assistant",
    note,
  });
  const { host, root } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [handed],
  });
  const block = host.querySelector(".fdy-pending-question-background");
  assert.ok(block, "the hand-over is background");
  assert.equal(block.textContent, note);
  assert.ok(block.classList.contains("line-clamp-12"));
  await act(async () => root.unmount());
  host.remove();
});

test("a hand-over shows a header status without repeating the title", async () => {
  const handed = item({
    id: "handed-title",
    sessionId: "sess_1",
    title: "Which colour for the header?",
    excerpt: "Which colour for the header?",
    handler: "person",
    handedReason: "assistant",
    rule: "handed_over",
    note: "Which colour for the header?",
  });
  const { host, root } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [handed],
  });
  assert.equal(host.querySelector(".fdy-pending-item-handed"), null);
  assert.equal(
    host
      .querySelector(".fdy-pending-item-title")
      .parentElement.querySelector(".fdy-badge").textContent,
    "Handed over",
  );
  assert.equal(
    host
      .querySelector(".fdy-pending-item")
      .textContent.split("Which colour for the header?").length - 1,
    1,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("one text contains another when it is the same words or that text cut short", () => {
  assert.equal(textContains("Pick A or B, then rerun.", "Pick A or B,…"), true);
  assert.equal(textContains("Pick A or B.", "Pick A or B.…"), true);
  assert.equal(textContains("Pick A or B.…", "Pick A or B."), false);
  assert.equal(textContains("Pick  A\nor B.", "Pick A or B."), true);
  assert.equal(textContains("Pick A or B.", "Pick C…"), false);
  assert.equal(textContains("Pick A or B.", ""), true);
});

test("a long hand-over whose title is its note cut short shows the note once", async () => {
  const note =
    "你在和高逸斌的私聊里让我用 AutoRun 重跑前天那十几个 case 的复现。找到两批候选：A＝17 单原批次；B＝9 单重跑批次。建议选 A。回复 A / B，就会以你的身份提交重跑。";
  const handed = item({
    id: "handed-long",
    sessionId: "sess_1",
    title: `${note}…`,
    excerpt: note,
    handler: "person",
    handedReason: "assistant",
    rule: "handed_over",
    note,
  });
  const { host, root } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [handed],
  });
  const card = host.querySelector(".fdy-pending-item");
  assert.equal(card.textContent.split("找到两批候选").length - 1, 1);
  const ask = card.querySelector(".fdy-pending-question-ask");
  assert.equal(ask.textContent, note);
  assert.ok(ask.classList.contains("line-clamp-3"));
  assert.equal(host.querySelector(".fdy-pending-item-handed"), null);
  assert.equal(card.querySelector(".fdy-badge").textContent, "Handed over");
  assert.equal(host.querySelectorAll(".fdy-pending-item-excerpt").length, 0);
  await act(async () => root.unmount());
  host.remove();
});

test("a group's heading shows where its items come from, and its name once", async () => {
  const byteWork = { id: "asst_bw", name: "ByteWork", isDefault: false };
  const { host, root } = await render({
    open: 2,
    bySession: { sess_1: 1, sess_bw: 1 },
    items: [
      item({ id: "chat-q" }),
      item({
        id: "bw-failed",
        source: "turn_failed",
        sessionId: "sess_bw",
        sessionTitle: "你好",
        workspaceName: "ByteWork",
        conversationAssistant: byteWork,
        updatedAt: "2026-10-29T09:00:00Z",
      }),
    ],
  });
  const headings = [...host.querySelectorAll("section header")];
  const bw = headings.find((h) => h.textContent.includes("ByteWork"));
  assert.ok(bw);
  assert.equal(bw.textContent.split("ByteWork").length - 1, 1);
  const chat = headings.find((h) => h.textContent.includes("Fix the export"));
  assert.match(
    chat.querySelector("svg").getAttribute("class"),
    /message-square-text/,
  );
  assert.match(bw.querySelector("svg").getAttribute("class"), /sparkles/);
  await act(async () => root.unmount());
  host.remove();
});

test("an open item says where it began: the person's own words, where and when", async () => {
  const started = item({
    id: "started",
    sessionId: "sess_1",
    handler: "person",
    handedReason: "assistant",
    assistantName: "ByteWork",
    note: "Pick A or B for the rerun?",
    title: "Pick A or B for the rerun?",
    excerpt: "Pick A or B for the rerun?",
    origin: {
      sessionId: "sess_parent",
      at: "2026-11-19T05:12:56Z",
      text: "/ai rerun the dozen cases from the day before yesterday",
      channel: "openlark",
      conversation: "Gao",
      conversationKind: "direct",
    },
  });
  const { host, root } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [started],
  });
  const line = host.querySelector(".fdy-pending-item-origin");
  assert.ok(line, "the origin line is shown");
  assert.match(
    line.textContent,
    /You said in openlark · direct chat with Gao · .*: \/ai rerun the dozen cases/,
  );
  assert.equal(line.closest("details").open, false);
  assert.equal(
    line.closest("details").querySelector("summary").textContent,
    "Your message",
  );
  assert.match(
    host.querySelector(".fdy-pending-question-ask").textContent,
    /Pick A or B/,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a decision the assistant made is marked in 已处理 and opens its chat to reply", async () => {
  const answered = item({
    id: "answered",
    sessionId: "sess_1",
    workspaceId: "ws_1",
    messageId: "msg_9",
    title: "Pick the export format",
    excerpt: "Pick the export format",
    state: "done",
    outcome: "assistant_answered",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const mine = item({
    id: "mine",
    sessionId: "sess_2",
    title: "Keep the closed rows blocked?",
    excerpt: "Keep the closed rows blocked?",
    state: "replied",
    outcome: "person_answered",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const { host, root } = await render({
    open: 0,
    bySession: {},
    items: [answered, mine],
  });
  const resolvedFilter = [...host.querySelectorAll("*")].find(
    (element) =>
      element.children.length === 0 &&
      element.textContent === "Resolved · 7 days",
  );
  assert.ok(resolvedFilter, "the resolved filter");
  await act(
    async () =>
      resolvedFilter.closest("button")?.click() ?? resolvedFilter.click(),
  );
  const decided = host.querySelector('[data-state="done"]');
  assert.ok(decided, "the assistant's decision is listed as resolved");
  assert.ok(
    decided.querySelector(".fdy-pending-item-decided"),
    "marked as the assistant's decision",
  );
  assert.match(decided.textContent, /Your assistant decided this/);
  const open = buttonNamed(decided, "Open the chat to see or reply");
  assert.ok(open, "the person can open the chat and reply there");
  await act(async () => open.click());
  assert.match(window.location.search, /message=msg_9/);
  const mineCard = host.querySelector('[data-state="replied"]');
  assert.ok(mineCard);
  assert.equal(mineCard.querySelector(".fdy-pending-item-decided"), null);
  assert.doesNotMatch(mineCard.textContent, /Your assistant decided this/);
  await act(async () => root.unmount());
  host.remove();
});

test("the assistant's answer sits under its mark, clamped to two lines; without one the card is as before", async () => {
  const sentence = "导出选 PDF，理由是报表要发给客户，PDF 在各设备上版式一致。";
  const answer = sentence
    .repeat(Math.ceil(300 / sentence.length))
    .slice(0, 300);
  assert.equal(answer.length, 300);
  const answered = item({
    id: "answered-long",
    sessionId: "sess_1",
    messageId: "msg_9",
    title: "Pick the export format",
    excerpt: "Pick the export format",
    state: "done",
    outcome: "assistant_answered",
    answer,
    answeredBy: "assistant",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const bare = item({
    id: "answered-bare",
    sessionId: "sess_2",
    title: "Pick the file name",
    excerpt: "Pick the file name",
    state: "done",
    outcome: "assistant_answered",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const { host, root } = await render({
    open: 0,
    bySession: {},
    items: [answered, bare],
  });
  const resolvedFilter = [...host.querySelectorAll("*")].find(
    (element) =>
      element.children.length === 0 &&
      element.textContent === "Resolved · 7 days",
  );
  assert.ok(resolvedFilter, "the resolved filter");
  await act(
    async () =>
      resolvedFilter.closest("button")?.click() ?? resolvedFilter.click(),
  );
  const longCard = [...host.querySelectorAll('[data-state="done"]')].find(
    (card) => card.textContent.includes("Pick the export format"),
  );
  assert.ok(longCard, "the answered card");
  const clamped = longCard.querySelector(".fdy-pending-item-answer");
  assert.ok(clamped, "the answer is a clamped text");
  assert.ok(clamped.classList.contains("line-clamp-2"), "two lines");
  assert.equal(clamped.textContent, answer);
  const mark = longCard.querySelector(".fdy-pending-item-decided");
  assert.ok(
    mark.compareDocumentPosition(clamped) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
    "the answer comes after the mark",
  );
  const bareCard = [...host.querySelectorAll('[data-state="done"]')].find(
    (card) => card.textContent.includes("Pick the file name"),
  );
  assert.ok(bareCard, "the card without an answer");
  assert.ok(bareCard.querySelector(".fdy-pending-item-decided"));
  assert.equal(bareCard.querySelector(".fdy-pending-item-answer"), null);
  await act(async () => root.unmount());
  host.remove();
});

async function showResolvedItems(host) {
  const resolvedFilter = [...host.querySelectorAll("*")].find(
    (element) =>
      element.children.length === 0 &&
      element.textContent === "Resolved · 7 days",
  );
  assert.ok(resolvedFilter, "the resolved filter");
  await act(
    async () =>
      resolvedFilter.closest("button")?.click() ?? resolvedFilter.click(),
  );
}

const cardTitled = (host, title, state) =>
  [...host.querySelectorAll(`[data-state="${state}"]`)].find((card) =>
    card.textContent.includes(title),
  );

test("a stuck helper shows its status and puts actions ahead of timing", async () => {
  const waiting = item({
    id: "waiting-helper",
    source: "helper_stuck",
    title: "The export helper is waiting",
    excerpt: "The export helper is waiting",
  });
  const { host, root } = await render({
    open: 1,
    bySession: {},
    items: [waiting],
  });
  try {
    const card = host.querySelector('[data-source="helper_stuck"]');
    const badge = card.querySelector(".fdy-badge");
    assert.equal(badge.textContent, "Waiting");
    assertBefore(badge, card.querySelector("time"));
    assertBefore(
      card.querySelector("button:not([aria-haspopup])"),
      card.querySelector("time"),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("an item the assistant closed with a reason says so, not that it decided it (assistant_closed)", async () => {
  const closed = item({
    id: "closed-reason",
    sessionId: "sess_1",
    title: "Send the report to the client?",
    excerpt: "Send the report to the client?",
    state: "dismissed",
    outcome: "assistant_closed",
    closeReason: "The client already got it on Monday.",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const bare = item({
    id: "closed-bare",
    sessionId: "sess_2",
    title: "Rename the folder?",
    excerpt: "Rename the folder?",
    state: "dismissed",
    outcome: "assistant_closed",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const { host, root } = await render({
    open: 0,
    bySession: {},
    items: [closed, bare],
  });
  await showResolvedItems(host);
  const withReason = cardTitled(
    host,
    "Send the report to the client?",
    "dismissed",
  );
  assert.ok(withReason, "the closed card");
  assert.match(
    withReason.textContent,
    /Closed by the assistant: The client already got it on Monday\./,
  );
  assert.ok(withReason.querySelector(".fdy-pending-item-closed"));
  assert.equal(withReason.querySelector(".fdy-pending-item-decided"), null);
  assert.doesNotMatch(withReason.textContent, /Your assistant decided this/);
  const withoutReason = cardTitled(host, "Rename the folder?", "dismissed");
  assert.ok(withoutReason, "the closed card without a reason");
  assert.match(withoutReason.textContent, /Closed by the assistant/);
  assert.doesNotMatch(withoutReason.textContent, /Closed by the assistant:/);
  assert.equal(
    withoutReason.querySelector(".fdy-pending-item-closed.line-clamp-2"),
    null,
  );
  assert.equal(withoutReason.querySelector(".fdy-pending-item-decided"), null);
  assert.doesNotMatch(withoutReason.textContent, /Your assistant decided this/);
  await act(async () => root.unmount());
  host.remove();
});

test("an approval shows its command without the fence lines, open and resolved; without detail it is as before", async () => {
  const command = "git push origin main";
  const commandDetail = [
    "```sh",
    command,
    "```",
    "In `/home/windeng/repo`",
  ].join("\n");
  const open = item({
    id: "approval-open",
    sessionId: "sess_1",
    title: "Allow this command?",
    excerpt: "Allow this command?",
    options: ["Approve", "Deny"],
    approval: true,
    detail: commandDetail,
  });
  const resolved = item({
    id: "approval-done",
    sessionId: "sess_2",
    title: "Allow these file changes?",
    excerpt: "Allow these file changes?",
    options: ["Approve", "Deny"],
    approval: true,
    detail: "- `src/a.ts`\n- `src/b.ts`",
    state: "replied",
    outcome: "person_answered",
    resolvedAt: "2026-11-17T09:00:00Z",
  });
  const bare = item({
    id: "approval-bare",
    sessionId: "sess_3",
    title: "Allow this other command?",
    excerpt: "Allow this other command?",
    options: ["Approve", "Deny"],
    approval: true,
  });
  const { host, root } = await render({
    open: 0,
    bySession: {},
    items: [open, resolved, bare],
  });
  const openCard = cardTitled(host, "Allow this command?", "open");
  assert.ok(openCard, "the open approval card");
  const openDetail = openCard.querySelector(".fdy-pending-item-approval");
  assert.ok(openDetail, "the detail is available in the open card");
  assert.ok(openCard.querySelector(".fdy-badge"));
  assert.equal(openDetail.closest("details").open, false);
  assertBefore(openDetail.closest("details"), buttonNamed(openCard, "Allow"));
  assert.ok(openDetail.querySelector("code"), "code is rendered as Markdown");
  assert.equal(openDetail.querySelector("code").textContent.trim(), command);
  assert.doesNotMatch(openDetail.textContent, /```/);
  assert.ok(buttonNamed(openCard, "Allow"), "Allow stays");
  assert.ok(buttonNamed(openCard, "Don't allow"), "Don't allow stays");
  const bareCard = cardTitled(host, "Allow this other command?", "open");
  assert.ok(bareCard, "the approval card without detail");
  assert.equal(bareCard.querySelector(".fdy-pending-item-approval"), null);
  assert.ok(buttonNamed(bareCard, "Allow"));
  await showResolvedItems(host);
  const resolvedCard = cardTitled(host, "Allow these file changes?", "replied");
  assert.ok(resolvedCard, "the resolved approval card");
  const resolvedDetail = resolvedCard.querySelector(
    ".fdy-pending-item-approval",
  );
  assert.ok(resolvedDetail, "the detail shows in the resolved card");
  assert.match(resolvedDetail.textContent, /src\/a\.ts/);
  assert.match(resolvedDetail.textContent, /src\/b\.ts/);
  assert.doesNotMatch(resolvedDetail.textContent, /`/);
  await act(async () => root.unmount());
  host.remove();
});

test("every approval uses the action row: Approve primary, Deny, Deny with reason opening an inline input", async () => {
  const approval = item({
    id: "approval-actions",
    sessionId: "sess_1",
    title: "Allow this command?",
    excerpt: "Allow this command?",
    options: ["Approve", "Deny"],
    approval: true,
  });
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [approval],
  });
  try {
    const card = cardTitled(host, "Review this permission", "open");
    assert.ok(card, "the approval card");
    assert.equal(card.querySelectorAll('input[type="radio"]').length, 0);
    assert.equal(buttonNamed(card, "Send"), undefined);
    assert.doesNotMatch(card.textContent, /\b1 question\b/);
    const approve = buttonNamed(card, "Allow");
    assert.ok(approve, "Allow is an action");
    assert.ok(approve.classList.contains("fdy-button-primary"));
    assert.ok(buttonNamed(card, "Don't allow"));
    const withReason = buttonNamed(card, "Deny and say what to change");
    assert.ok(withReason, "Deny with reason is an action");
    await act(async () => withReason.click());
    const field = card.querySelector("textarea, input[type='text']");
    assert.ok(field, "the reason input opens inline");
    await typeInto(field, "Use the staging path");
    const sendReason = card.querySelector('button[aria-label="Send"]');
    assert.ok(sendReason, "the reason is sent");
    await act(async () => sendReason.click());
    const posted = calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/queue"),
    );
    assert.equal(posted.length, 1);
    assert.match(posted[0].body.text, /Use the staging path/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("an approval that carries its native question still uses the action row and answers as the question form does", async () => {
  const { parseAgentQuestionReply } = await import("@bd777/foundry-protocol");
  const plan = item({
    id: "plan-approval",
    sessionId: "sess_1",
    messageId: "turn/call_plan",
    title: "Approve this plan?",
    excerpt: "Approve this plan?",
    options: ["Approve", "Deny"],
    approval: true,
    detail: "Run `touch plan.txt` in the workspace.",
    questions: [
      {
        title: "Approve this plan?",
        options: ["Approve", "Deny"],
        approval: true,
        detail: "Run `touch plan.txt` in the workspace.",
      },
    ],
  });
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [plan],
  });
  try {
    const card = host.querySelector("article");
    assert.equal(card.querySelectorAll('input[type="radio"]').length, 0);
    assert.equal(buttonNamed(card, "Send"), undefined);
    assert.ok(
      buttonNamed(card, "Allow").classList.contains("fdy-button-primary"),
    );
    assert.ok(buttonNamed(card, "Don't allow"));
    assert.ok(buttonNamed(card, "Deny and say what to change"));
    await act(async () => buttonNamed(card, "Allow").click());
    const posted = calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/queue"),
    );
    assert.equal(posted.length, 1);
    assert.deepEqual(
      parseAgentQuestionReply(posted[0].body.text).map(
        ({ itemId, index, answer }) => [itemId, index, answer],
      ),
      [["call_plan", 0, "Approve"]],
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("clicking Approve answers with the approve option", async () => {
  const approval = item({
    id: "approval-click",
    sessionId: "sess_1",
    title: "Allow this command?",
    excerpt: "Allow this command?",
    options: ["Approve", "Deny"],
    approval: true,
  });
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [approval],
  });
  try {
    const card = cardTitled(host, "Review this permission", "open");
    await act(async () => buttonNamed(card, "Allow").click());
    const posted = calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/queue"),
    );
    assert.equal(posted.length, 1);
    assert.match(posted[0].body.text, /Approve/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a single question shows no count, and a waiting card shows its words once", async () => {
  const single = item({
    id: "single-q",
    source: "assistant_question",
    sessionId: "sess_1",
    title: "Which refund?",
    excerpt: "Which refund?",
    options: ["A", "B"],
    questionDetails: { header: "Refund" },
  });
  const note =
    "Done reading. " + "Check the boundary dates carefully. ".repeat(4);
  const stuck = item({
    id: "stuck-once",
    source: "helper_stuck",
    sessionId: "sess_2",
    title: "Helper is waiting",
    excerpt: "Check the boundary dates carefully. ".repeat(4),
    handler: "person",
    handedReason: "assistant",
    note,
  });
  const { host, root } = await render({
    open: 2,
    bySession: { sess_1: 1, sess_2: 1 },
    items: [single, stuck],
  });
  try {
    assert.doesNotMatch(host.textContent, /\b1 question\b/);
    const card = host.querySelector('article[data-source="helper_stuck"]');
    assert.ok(card, "the waiting card");
    const occurrences =
      card.textContent.split("Check the boundary dates").length - 1;
    assert.equal(occurrences, 4, "the note's text appears once, not twice");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a reply to an older question item names that question's message, so it answers that question (DEV-292b)", async () => {
  const { parseAgentQuestionReply, agentQuestionReplyText } =
    await import("../src/components/conversation/agent-questions.ts");
  const older = "2026-11-17T08:00:00Z";
  const newer = "2026-11-18T08:00:00Z";
  const list = {
    open: 2,
    bySession: { sess_1: 2 },
    items: [
      item({
        id: "pnd_new",
        source: "question",
        messageId: "sess_1/msg_new_7",
        title: "Use the monthly totals instead?",
        excerpt: "Use the monthly totals instead?",
        createdAt: newer,
        updatedAt: newer,
      }),
      item({
        id: "pnd_old",
        source: "question",
        messageId: "sess_1/turn_3/msg_old_42",
        title: "Q4 cumulative or per month?",
        excerpt: "Q4 cumulative or per month?",
        createdAt: older,
        updatedAt: older,
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  const olderCard = [...host.querySelectorAll("article")].find((article) =>
    article.textContent.includes("Q4 cumulative or per month?"),
  );
  assert.ok(olderCard, "the older question is listed");
  await act(async () => buttonNamed(olderCard, "Reply…").click());
  const textarea = olderCard.querySelector("textarea");
  assert.ok(textarea, "its own reply box");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(textarea, "per month");
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => sendButton(olderCard).click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const sent = calls.find((call) =>
    call.path.includes("/api/chats/sess_1/queue"),
  );
  assert.ok(sent, JSON.stringify(calls));
  assert.equal(sent.body.steer, true);
  assert.equal(
    sent.body.text,
    agentQuestionReplyText(
      "msg_old_42",
      [{ title: "Q4 cumulative or per month?" }],
      ["per month"],
    ),
  );
  assert.deepEqual(parseAgentQuestionReply(sent.body.text), [
    {
      itemId: "msg_old_42",
      index: 0,
      question: "Q4 cumulative or per month?",
      answer: "per month",
      noAnswer: false,
      reason: "",
    },
  ]);
  await act(async () => root.unmount());
  host.remove();
});

test("other items keep the quoted reply, even with a message id", async () => {
  const failed = item({
    source: "turn_failed",
    messageId: "sess_1/msg_fail_3",
    title: "API Error: 503",
    excerpt: "API Error: 503",
  });
  assert.equal(
    pendingReplyText(failed, "Retry later"),
    "> API Error: 503\n\nRetry later",
  );
});

test("an item waiting on the person is answered through its entry, not a chat", () => {
  assert.equal(pendingReplyRoute({ source: "item_wait" }), "answer");
  assert.equal(
    pendingReplyRoute({ source: "item_wait", sessionId: "sess_holder" }),
    "answer",
  );
});

test("a reply goes to the item an assistant asked, and a withdrawn question says so", () => {
  assert.equal(
    pendingReplyRoute({ source: "assistant_question", sessionId: "sess_home" }),
    "answer",
  );
  assert.equal(
    pendingReplyRoute({ source: "question", sessionId: "sess_1" }),
    "chat",
  );
  assert.equal(
    pendingReplyRoute({
      source: "issue_question",
      issueId: "iss_1",
      eventId: "evt_1",
      sessionId: "sess_1",
    }),
    "issue",
  );
  assert.equal(pendingReplyRoute({ source: "notice" }), "none");
  assert.equal(
    pendingStatusKey({ state: "done", outcome: "withdrawn" }),
    "outcome.withdrawn",
  );
  assert.equal(
    pendingStatusKey({ state: "done", outcome: "person_answered" }),
    "state.done",
  );
});

test("an assistant's question is answered through its item, one option at a time", async () => {
  const list = {
    open: 1,
    bySession: { sess_home: 1 },
    items: [
      item({
        id: "pnd_q1",
        source: "assistant_question",
        sessionId: "sess_home",
        conversationAssistant: { id: "asst_1", name: "Ada", isDefault: true },
        title: "Which folder should the receipt go to?",
        excerpt: "Which folder should the receipt go to?",
        options: ["Q3 folder", "Travel"],
      }),
    ],
  };
  const { host, root, calls } = await render(list);
  assert.equal(
    host.querySelector("#pending-item-pnd_q1 article a").textContent,
    "Conversation Fix the export",
  );
  await act(async () => optionButton(host, "Travel").click());
  await act(async () => buttonNamed(host, "Send").click());
  const answered = calls.find((call) =>
    call.path.endsWith("/api/pending-items/pnd_q1/answer"),
  );
  assert.ok(answered, JSON.stringify(calls));
  assert.equal(answered.method, "POST");
  assert.deepEqual(answered.body, { text: "Travel" });
  assert.equal(
    calls.some((call) => call.path.includes("/api/chats/")),
    false,
    "the answer went into the chat as a message",
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a notice's link names its item, and the item's card has its own id", () => {
  assert.equal(pendingFocusItemId("?item=pnd_1"), "pnd_1");
  assert.equal(pendingFocusItemId("?item="), "");
  assert.equal(pendingFocusItemId(""), "");
  assert.equal(pendingItemDomId("pnd_1"), "pending-item-pnd_1");
});

const noteItem = (fields) =>
  item({
    id: "pnd_note",
    source: "notice",
    assistantId: "asst_1",
    assistantName: "Ada",
    title: "The image did not make it into the thread",
    excerpt: "The image did not make it into the thread.",
    updatedAt: "2026-10-29T12:00:00Z",
    ...fields,
  });

test("notices form their own group after the requests and count nowhere", async () => {
  const items = [
    item({ id: "ask", updatedAt: "2026-10-29T08:00:00Z" }),
    noteItem({}),
    noteItem({ id: "pnd_note_2", assistantId: "asst_2", assistantName: "Bo" }),
  ];
  const groups = groupPendingItems(
    items,
    "open",
    "Untitled",
    "Personal",
    "Default assistant",
    "For your information",
  );
  assert.deepEqual(
    groups.map((group) => [group.title, group.items.map((x) => x.id)]),
    [
      ["Fix the export", ["ask"]],
      // Newer than the request, still after it; both assistants' notes in one.
      ["For your information", ["pnd_note", "pnd_note_2"]],
    ],
  );
  const { host, root } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    noticeOpen: 2,
    items,
  });
  try {
    assert.match(host.textContent, /Open · 1/);
    const headings = [...host.querySelectorAll("section h2")].map(
      (heading) => heading.textContent,
    );
    assert.deepEqual(headings, ["Fix the export", "For your information"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("refresh bursts let a slow pending list render and queue one follow-up", async () => {
  let pending;
  function Probe() {
    pending = usePendingItems();
    return null;
  }
  const reads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_, { signal }) =>
    new Promise((resolve) => reads.push({ resolve, signal }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Probe)));
    for (let count = 0; count < 5; count++) pending.refresh();
    assert.equal(reads.length, 1);
    assert.equal(reads[0].signal.aborted, false);

    await act(async () =>
      reads[0].resolve(answer({ items: [item({ id: "initial" })] })),
    );
    assert.equal(pending.list.items[0].id, "initial");
    assert.equal(reads.length, 2);
    await act(async () =>
      reads[1].resolve(answer({ items: [item({ id: "refreshed" })] })),
    );
    assert.equal(pending.list.items[0].id, "refreshed");
    assert.equal(reads.length, 2);

    // Left, the list is held for the person's return: its read lands, and
    // the follow-up waits for the return.
    pending.refresh();
    pending.refresh();
    await act(async () => root.unmount());
    assert.equal(reads[2].signal.aborted, false);
    await act(async () => reads[2].resolve(answer({ items: [] })));
    assert.equal(reads.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a completed write supersedes an in-flight pending list read", async () => {
  let pending;
  function Probe() {
    pending = usePendingItems();
    return null;
  }
  const open = item({ id: "answered", state: "open" });
  const done = { ...open, state: "done" };
  const reads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_, { method, signal }) =>
    method === "POST"
      ? Promise.resolve(answer(done))
      : new Promise((resolve) => reads.push({ resolve, signal }));
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => reads[0].resolve(answer({ items: [open] })));
    pending.refresh();

    await act(async () => pending.changeState(open, "done"));
    assert.equal(pending.list.items[0].state, "done");
    assert.equal(reads.length, 2, "one read at a time");

    // The read that began before the write may not show it: its answer is
    // dropped and the list is read again.
    await act(async () => reads[1].resolve(answer({ items: [open] })));
    assert.equal(pending.list.items[0].state, "done");
    assert.equal(reads.length, 3);
    await act(async () => reads[2].resolve(answer({ items: [done] })));
    assert.equal(pending.list.items[0].state, "done");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
  }
});

test("the list's own counts leave notices out: open, per chat and apart", async () => {
  let seen;
  function Probe() {
    seen = usePendingItems().list;
    return null;
  }
  globalThis.fetch = async () =>
    answer({
      assistants: [],
      open: 1,
      bySession: { sess_1: 1 },
      noticeOpen: 1,
      items: [
        item({ id: "ask" }),
        noteItem({ sessionId: "sess_1" }),
        item({ id: "helper", handler: "assistant" }),
      ],
    });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  try {
    assert.equal(seen.open, 1);
    assert.deepEqual(seen.bySession, { sess_1: 1 });
    assert.equal(seen.noticeOpen, 1);
    assert.equal(seen.assistantOpen, 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a chat's bar counts its requests, not a notice posted in it", async () => {
  const { PendingChatBarView: PendingChatBar } =
    await import("../src/features/pending/pending-chat-bar.tsx");
  const pending = {
    list: {
      open: 1,
      bySession: { sess_1: 1 },
      items: [
        item({ id: "a", title: "Keep the closed rows blocked?" }),
        noteItem({ sessionId: "sess_1" }),
      ],
    },
    changeState: async () => undefined,
    reply: async () => undefined,
    refresh: () => undefined,
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(PendingChatBar, { pending, sessionId: "sess_1" }),
    ),
  );
  try {
    assert.match(host.textContent, /Waiting on you · 1/);
    // A chat whose only open entry is a notice shows no bar.
    await act(async () =>
      root.render(
        createElement(PendingChatBar, {
          pending: {
            ...pending,
            list: {
              ...pending.list,
              items: [noteItem({ sessionId: "sess_1" })],
            },
          },
          sessionId: "sess_1",
        }),
      ),
    );
    assert.equal(host.querySelector("section"), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a request says whether its Feishu card went out, or why not", async () => {
  const { pendingNoticeText } =
    await import("../src/features/pending/pending-model.ts");
  const en = i18n.getFixedT("en", "pending");
  await i18n.loadLanguages("zh-CN");
  const zh = i18n.getFixedT("zh-CN", "pending");
  const said = (notice, t = en, fields = {}) =>
    pendingNoticeText(item({ notice, ...fields }), t);
  assert.equal(said({ state: "queued" }), "Sending to Feishu");
  assert.equal(said({ state: "sending" }), "Sending to Feishu");
  assert.equal(said({ state: "sent" }), "Sent to Feishu");
  assert.equal(said({ state: "answered" }), "Answered in Feishu");
  assert.equal(said({ state: "failed" }), "Failed to send to Feishu");
  assert.equal(said({ state: "superseded" }), "");
  assert.equal(said(undefined), "");
  assert.equal(said({ state: "sent" }, en, { state: "done" }), "");
  const reasons = {
    no_sinks: [
      "Not sent to Feishu: no notice channel is set",
      "未发到飞书：没有设置通知渠道",
    ],
    kind_not_taken: [
      "Not sent to Feishu: the notice setting leaves this kind out",
      "未发到飞书：通知设置没有勾选这类事项",
    ],
    not_card_sink: [
      "Not sent to Feishu: the notice channel is not the Foundry bot",
      "未发到飞书：通知渠道不是 Foundry 机器人",
    ],
    bot_not_paired: [
      "Not sent to Feishu: the Foundry bot has no direct chat with you",
      "未发到飞书：Foundry 机器人还没有和你的私聊",
    ],
    no_origin: [
      "Not sent to Feishu: the server has no Web address",
      "未发到飞书：服务器没有配置 Web 地址",
    ],
    assistant_unreadable: [
      "Not sent to Feishu: the assistant could not be read",
      "未发到飞书：读不到助理",
    ],
  };
  for (const [reason, [english, chinese]] of Object.entries(reasons)) {
    assert.equal(said({ skipped: reason }), english);
    assert.equal(said({ skipped: reason }, zh), chinese);
  }
  assert.equal(said({ state: "sent" }, zh), "已发到飞书");

  // The card states it in its fact line, the page's and the bar's alike.
  const { host, root } = await render({
    open: 2,
    bySession: { sess_1: 1, sess_2: 1 },
    items: [
      item({ id: "sent", notice: { state: "sent" } }),
      item({
        id: "skipped",
        sessionId: "sess_2",
        title: "Which day?",
        notice: { skipped: "bot_not_paired" },
      }),
    ],
  });
  try {
    const facts = [...host.querySelectorAll(".fdy-pending-item-card-sent")].map(
      (fact) => fact.textContent,
    );
    assert.deepEqual(facts.sort(), [
      "Not sent to Feishu: the Foundry bot has no direct chat with you",
      "Sent to Feishu",
    ]);
    assert.ok(
      host
        .querySelector(".fdy-pending-item-card-sent")
        .closest("p")
        .querySelector("time"),
      "in the line with its time",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("the reply is the chat's composer: its skills, attached files sent with the reply, Escape closes it", async () => {
  const { host, root, calls } = await render({
    open: 1,
    bySession: { sess_1: 1 },
    items: [
      item({ id: "pnd_chat", source: "turn_failed", excerpt: "Build broke" }),
    ],
  });
  const card = host.querySelector("article");
  await act(async () => buttonNamed(card, "Reply").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const textarea = card.querySelector("textarea");
  assert.ok(textarea, "the reply box");
  // The skills of the chat it goes to: its workspace's and its agent's.
  assert.ok(
    calls.some((call) => call.path.startsWith("/api/foundry-data?")),
    JSON.stringify(calls),
  );
  await typeInto(textarea, "/");
  textarea.setSelectionRange(1, 1);
  await act(async () =>
    textarea.dispatchEvent(new window.Event("click", { bubbles: true })),
  );
  const options = [...host.querySelectorAll("[role=option]")].map(
    (option) => option.textContent,
  );
  assert.ok(
    options.some((text) => text.includes("code-review")),
    JSON.stringify(options),
  );
  assert.ok(
    options.some((text) => text.includes("debug")),
    JSON.stringify(options),
  );
  // Files go through the chat's upload, to the item's workspace.
  assert.ok(card.querySelector('button[aria-label="Attach context"]'));
  const picker = card.querySelector('input[type="file"]');
  assert.ok(picker, "the composer's file picker");
  const file = new File(["png"], "shot.png", { type: "image/png" });
  Object.defineProperty(picker, "files", {
    configurable: true,
    value: [file],
  });
  await act(async () =>
    picker.dispatchEvent(new window.Event("change", { bubbles: true })),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const upload = calls.find((call) => call.path === "/api/attachments");
  assert.ok(upload, JSON.stringify(calls));
  assert.equal(upload.body.get("workspaceId"), "ws_1");
  assert.ok(
    card.querySelector('button[aria-label="Remove shot.png"]'),
    "the attached file waits above the input",
  );
  await typeInto(textarea, "Retry with the cache cleared");
  await act(async () => sendButton(card).click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const sent = calls.find((call) =>
    call.path.includes("/api/chats/sess_1/queue"),
  );
  assert.ok(sent, JSON.stringify(calls));
  assert.equal(sent.body.text, "> Build broke\n\nRetry with the cache cleared");
  assert.deepEqual(sent.body.attachments, [shotAttachment]);
  assert.equal(
    card.querySelector("textarea"),
    null,
    "the reply closes once sent",
  );
  // Escape closes a reopened reply; with "/" typed, the open menu takes the
  // first Escape and the next one closes the reply.
  await act(async () => buttonNamed(card, "Reply").click());
  const again = card.querySelector("textarea");
  const escape = () =>
    act(async () =>
      again.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  await typeInto(again, "/");
  assert.ok(document.querySelector(".fdy-slash-menu"), "the skill menu opens");
  await escape();
  assert.equal(document.querySelector(".fdy-slash-menu"), null);
  assert.ok(
    card.querySelector("textarea"),
    "the first Escape only closes the menu",
  );
  await escape();
  assert.equal(card.querySelector("textarea"), null);
  await act(async () => root.unmount());
  host.remove();
});

test("an answer that is not a chat message takes no files and offers no skills", async () => {
  const { host, root, calls } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        id: "pnd_ask",
        source: "assistant_question",
        sessionId: "sess_home",
      }),
    ],
  });
  await act(async () => buttonNamed(host, "Reply…").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(host.querySelector("textarea"), "the reply box");
  assert.equal(host.querySelector('button[aria-label="Attach context"]'), null);
  assert.equal(host.querySelector('input[type="file"]'), null);
  assert.equal(
    calls.some((call) => call.path.startsWith("/api/foundry-data?")),
    false,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a structured item wait keeps prompt breaks and submits choice indexes with custom words", async () => {
  const prompt =
    "首轮盘点已完成。\n请选下一步。\n\n- 优先复用已有资源\n- 保留回滚路径";
  const { host, root, calls } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        source: "item_wait",
        sessionId: undefined,
        itemWaitText: prompt,
        waitQuestion: {
          choices: [
            { label: "测试对账" },
            { label: "准备测试数据" },
            { label: "等待授权" },
          ],
          recommended: [1],
          multiSelect: true,
        },
      }),
    ],
  });
  try {
    const question = host.querySelector(".fdy-pending-question-ask");
    assert.ok(question.querySelector("br"), "soft line breaks remain visible");
    assert.equal(question.querySelectorAll("li").length, 2);
    const data = optionButton(host, "准备测试数据");
    assert.equal(data.type, "checkbox");
    assert.match(data.labels[0].textContent, /Recommended/);
    await act(async () => data.click());
    await act(async () => optionButton(host, "测试对账").click());
    await act(async () => host.querySelector('input[value="other"]').click());
    await typeInto(host.querySelector("textarea"), "保留原始数据");
    await act(async () => sendButton(host).click());
    const answer = calls.find((call) => call.path.endsWith("/pnd_1/answer"));
    assert.deepEqual(answer?.body, {
      text: "测试对账, 准备测试数据, 保留原始数据",
      selection: { indexes: [0, 1], custom: "保留原始数据" },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a question set keeps its Background above the action footer inside a card that does not clip its own height", async () => {
  const { host, root } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        source: "assistant_question",
        context: "Before deciding:\n\n- Check PPE\n- Check the logs",
        questions: [
          { title: "Which environment?", options: ["PPE", "Local"] },
          { title: "Which checks?", options: ["Reconciliation", "Logs"] },
        ],
      }),
    ],
  });
  try {
    const card = host.querySelector(".fdy-pending-item");
    // overflow-hidden makes the card a scroll container: inside a fixed-height
    // dialog body its grid row shrinks to the body and clips the footer
    // instead of letting the body scroll. overflow-clip keeps the rounded
    // corners without that, and keeps the footer's sticky scroller the body.
    assert.ok(card.classList.contains("overflow-clip"));
    assert.ok(!card.classList.contains("overflow-hidden"));
    const background = buttonNamed(card, "Background");
    const footer = buttonNamed(card, "Next question").closest(".border-t");
    // Only a scroller without bottom padding provides the sticky context.
    assert.ok(!footer.classList.contains("sticky"));
    assert.ok(
      background.compareDocumentPosition(footer) &
        window.Node.DOCUMENT_POSITION_FOLLOWING,
      "Background is part of the content above the actions",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("the question form sticks its footer only where the scroller has no bottom padding, and Next never turns into Submit mid-click", async () => {
  const { QuestionForm, StickyQuestionFooterContext } =
    await import("../src/components/conversation/question-form.tsx");
  const questions = [
    { title: "One?", options: ["a", "b"] },
    { title: "Two?", options: ["c", "d"] },
  ];
  const responses = [
    { indexes: [0], custom: "", text: "" },
    { indexes: [0], custom: "", text: "" },
  ];
  const submitted = [];
  for (const sticky of [false, true]) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const form = createElement(QuestionForm, {
      questions,
      responses,
      onChange: () => {},
      onSubmit: (answers) => submitted.push(answers),
    });
    await act(async () =>
      root.render(
        createElement(
          StickyQuestionFooterContext.Provider,
          { value: sticky },
          form,
        ),
      ),
    );
    try {
      const next = buttonNamed(host, "Next question");
      const footer = next.closest(".border-t");
      assert.equal(footer.classList.contains("sticky"), sticky);
      assert.equal(footer.classList.contains("bottom-0"), sticky);
      await act(async () => next.click());
      // React reused the Next button's element for Submit, so the click that
      // moved to the last page also submitted the form (its type changed
      // during the click). Each action is its own element.
      const submit = buttonNamed(host, "Submit 2 answers");
      assert.notEqual(submit, next);
      assert.equal(submit.type, "submit");
      assert.deepEqual(submitted, []);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }
});

test("a structured question card puts its Background before the answer form", async () => {
  const { host, root } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        source: "question",
        sessionId: "sess_1",
        messageId: "msg_1",
        context: "Before deciding:\n\n- Check PPE\n- Check the logs",
        questions: [
          { title: "Which environment?", options: ["PPE", "Local"] },
          { title: "Which checks?", options: ["Reconciliation", "Logs"] },
        ],
      }),
    ],
  });
  try {
    const card = host.querySelector(".fdy-pending-item");
    const background = buttonNamed(card, "Background");
    const form = card.querySelector("form");
    assert.ok(form);
    assert.ok(
      background.compareDocumentPosition(form) &
        window.Node.DOCUMENT_POSITION_FOLLOWING,
      "Background precedes the form and its footer",
    );
    assert.ok(!form.contains(background));
    assert.ok(card.classList.contains("overflow-clip"));
    assert.ok(!card.classList.contains("overflow-hidden"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("an assistant question set sends one complete ordered answer", async () => {
  const { host, root, calls } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        source: "assistant_question",
        context: "Before deciding:\n\n- Check PPE\n- Check the logs",
        questions: [
          {
            title: "Which environment?",
            header: "Environment",
            options: ["PPE", "Local"],
            recommended: [0],
          },
          {
            title: "Which checks?",
            header: "Checks",
            options: ["Reconciliation", "Logs"],
            multiSelect: true,
          },
        ],
      }),
    ],
  });
  try {
    const card = host.querySelector(".fdy-pending-item");
    assert.equal(
      card.querySelector(".fdy-pending-item-title").textContent,
      "2 questions for you",
    );
    assert.equal(card.textContent.match(/Which environment\?/g)?.length, 1);
    const background = buttonNamed(card, "Background");
    const prose = document.getElementById(
      background.getAttribute("aria-controls"),
    );
    assert.equal(background.parentElement, prose.parentElement);
    assert.ok(background.parentElement.classList.contains("bg-panel-soft"));
    assert.equal(background.getAttribute("aria-expanded"), "false");
    assert.ok(prose.classList.contains("line-clamp-12"));
    assert.equal(prose.querySelectorAll("li").length, 2);
    await act(async () => background.click());
    assert.equal(background.getAttribute("aria-expanded"), "true");
    assert.ok(!prose.classList.contains("line-clamp-12"));
    await act(async () => background.click());
    assert.equal(background.getAttribute("aria-expanded"), "false");
    assert.ok(optionButton(host, "PPE")?.checked);
    await act(async () => buttonNamed(card, "Next question").click());
    const submit = buttonNamed(card, "Submit 2 answers");
    assert.ok(submit?.disabled);
    await act(async () => optionButton(host, "Logs").click());
    await act(async () =>
      card.querySelector('fieldset input[value="other"]').click(),
    );
    await typeInto(card.querySelector("textarea"), "Keep the logs");
    await act(async () => buttonNamed(card, "Previous").click());
    assert.ok(optionButton(host, "PPE")?.checked);
    await act(async () => buttonNamed(card, "Next question").click());
    assert.equal(card.querySelector("textarea").value, "Keep the logs");
    await act(async () => buttonNamed(card, "Submit 2 answers").click());
    const answer = calls.find((call) => call.path.endsWith("/pnd_1/answer"));
    assert.deepEqual(answer?.body, {
      text: "PPE\nLogs, Keep the logs",
      answers: ["PPE", "Logs, Keep the logs"],
      questionSelections: [
        { indexes: [0], custom: "" },
        { indexes: [1], custom: "Keep the logs" },
      ],
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

const subscriptionWrite = (id, createdAt, fields = {}, detail = {}) =>
  item({
    id,
    source: "connector_write",
    assistantId: "asst_1",
    assistantName: "Ada",
    sessionId: "sess_1",
    title: "Canwen Deng 团队密钥",
    excerpt: "",
    createdAt,
    connectorWrite: {
      proposalId: `p_${id}`,
      action: "write",
      accountName: "Canwen Deng 团队密钥",
      operation:
        "PATCH /api/connectors/appstoreconnect/gateway/v1/subscriptions/1",
      expiresAt: "2099-01-01T00:00:00Z",
      body: '{\n  "data": {\n    "attributes": {\n      "reviewNote": "新用户前 14 天免费不限次数，之后每月 10 次"\n    }\n  }\n}',
      fromHelper: true,
      group: "key:review-notes",
      ...detail,
    },
    ...fields,
  });

test("open writes of one session and group share one card; other writes stay apart (DEV-412)", () => {
  const writes = [
    subscriptionWrite("pnd_w2", "2026-12-09T05:00:02Z"),
    subscriptionWrite("pnd_w1", "2026-12-09T05:00:01Z"),
    subscriptionWrite(
      "pnd_other_group",
      "2026-12-09T05:00:03Z",
      {},
      { group: "key:other" },
    ),
    subscriptionWrite("pnd_other_session", "2026-12-09T05:00:04Z", {
      sessionId: "sess_2",
    }),
    subscriptionWrite(
      "pnd_ungrouped",
      "2026-12-09T05:00:05Z",
      {},
      { group: undefined },
    ),
    subscriptionWrite("pnd_done", "2026-12-09T05:00:06Z", { state: "done" }),
  ];
  const cards = pendingCards(writes);
  assert.deepEqual(
    cards.map((card) => [
      card.item.id,
      card.item.writeSet?.map((write) => write.id),
    ]),
    [
      ["pnd_w1", ["pnd_w1", "pnd_w2"]],
      ["pnd_other_group", undefined],
      ["pnd_other_session", undefined],
      ["pnd_ungrouped", undefined],
      ["pnd_done", undefined],
    ],
  );
});

test("a write group is one card whose writes are answered and reported one by one (DEV-412)", async () => {
  const list = {
    open: 3,
    bySession: { sess_1: 3 },
    items: [1, 2, 3].map((n) =>
      subscriptionWrite(
        `pnd_w${n}`,
        `2026-12-09T05:00:0${n}Z`,
        {},
        {
          purpose: `Subscription ${n}: update the review note`,
          targetName: undefined,
        },
      ),
    ),
  };
  const { host, root, calls } = await render(list);
  const outcomes = {
    pnd_w1: { status: "failed", error: "the connector answered 409" },
    pnd_w2: { status: "applied" },
    pnd_w3: { status: "declined" },
  };
  serverAnswering(list, calls, outcomes);
  const cards = [...host.querySelectorAll('[data-source="connector_write"]')];
  assert.equal(cards.length, 1, host.innerHTML);
  const card = cards[0];
  assert.match(card.textContent, /Allow these 3 writes\?/);
  assert.equal(card.querySelector(".fdy-badge").textContent, "Approval");
  assert.match(host.textContent, /Open · 3/);
  assert.ok(card.querySelector("time"), "an open card says when it expires");
  const rows = [...card.querySelectorAll("li[data-write-id]")];
  // Each row says which object it is without opening the details.
  for (const row of rows) {
    const line = row.querySelector("strong + p");
    assert.equal(
      line.textContent,
      "PATCH subscriptions/1 · Canwen Deng 团队密钥",
    );
    // One line with an ellipsis; the full text is the title.
    assert.equal(line.title, line.textContent);
    assert.ok(line.classList.contains("truncate"));
  }
  assert.deepEqual(
    rows.map((row) => row.querySelector("strong").textContent),
    [1, 2, 3].map((n) => `Subscription ${n}: update the review note`),
  );
  // The three bodies are the same: one disclosure says so, not three.
  assert.equal(card.querySelectorAll("details").length, 1);
  assert.match(
    card.querySelector("details").textContent,
    /the same for all 3 writes/,
  );
  assert.ok(buttonNamed(card, "Allow all 3"));
  assert.ok(buttonNamed(card, "Don't allow any"));
  const decideCalls = () => calls.filter((call) => /\/decide$/.test(call.path));

  // Partial answer: allow the middle write alone; the others keep waiting.
  await act(async () => buttonNamed(rows[1], "Allow").click());
  assert.deepEqual(
    decideCalls().map((call) => [call.path.split("/").at(-2), call.body.allow]),
    [["pnd_w2", true]],
  );
  assert.match(rows[1].textContent, /Allowed — sent/);
  assert.equal(
    rows[1].querySelector('[data-outcome="applied"] svg') !== null,
    true,
  );
  assert.equal(buttonNamed(rows[1], "Allow"), undefined);
  // Partly answered: still open, says how far, and the count has dropped.
  assert.equal(card.dataset.state, "open");
  assert.equal(card.querySelector(".fdy-badge").textContent, "1 of 3 decided");
  assert.match(host.textContent, /Open · 2/);
  // A read in between (the Server lists the answered write as done and held)
  // does not take the row off the card or reset its count.
  // The Server announces the change; the list is read again.
  await act(async () => {
    await liveStore.refresh(pendingInbox, undefined).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  assert.equal(host.querySelectorAll("li[data-write-id]").length, 3);
  assert.equal(card.querySelector(".fdy-badge").textContent, "1 of 3 decided");
  assert.match(rows[1].textContent, /Allowed — sent/);
  assert.match(host.textContent, /Open · 2/);
  assert.ok(buttonNamed(rows[0], "Allow"));
  assert.ok(buttonNamed(card, "Allow all 2"));

  // Refuse the third alone, then let the first fail: each write shows its
  // own outcome and the others are unaffected.
  await act(async () => buttonNamed(rows[2], "Don't allow").click());
  assert.match(rows[2].textContent, /Not allowed — nothing was sent/);
  assert.equal(card.querySelector(".fdy-badge").textContent, "2 of 3 decided");
  assert.match(host.textContent, /Open · 1/);
  assert.equal(buttonNamed(card, "Allow all 1"), undefined);
  await act(async () => buttonNamed(rows[0], "Allow").click());
  // A failure is a warning, not a quiet line.
  const failure = rows[0].querySelector('[data-outcome="failed"]');
  assert.equal(failure?.getAttribute("role"), "alert");
  assert.match(
    failure.textContent,
    /Allowed, but not sent: the connector answered 409/,
  );
  // Every write decided: the card reads as resolved, with no expiry, and
  // nothing is left open.
  assert.equal(card.dataset.state, "done");
  assert.match(card.textContent, /3 writes decided/);
  assert.doesNotMatch(card.textContent, /Allow these 3 writes/);
  assert.equal(card.querySelector(".fdy-badge").textContent, "Done");
  assert.equal(card.querySelector("time"), null);
  assert.equal(buttonNamed(card, "Allow all 1"), undefined);
  assert.match(host.textContent, /Open · 0/);
  assert.deepEqual(
    decideCalls().map((call) => [call.path.split("/").at(-2), call.body.allow]),
    [
      ["pnd_w2", true],
      ["pnd_w3", false],
      ["pnd_w1", true],
    ],
  );
  // Once the Server stops holding the group (its hold is over) the next
  // read takes the decided card off the open list.
  for (const id of ["pnd_w1", "pnd_w2", "pnd_w3"])
    serverDecides(list, id, { status: "applied" }, false);
  // The Server announces the change; the list is read again.
  await act(async () => {
    await liveStore.refresh(pendingInbox, undefined).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  assert.equal(host.querySelector('[data-source="connector_write"]'), null);
  assert.match(host.textContent, /Open · 0/);
  await act(async () => root.unmount());
  host.remove();
});

test("Allow all answers every waiting write in order, each with its own request", async () => {
  const list = {
    open: 2,
    bySession: { sess_1: 2 },
    items: [1, 2].map((n) =>
      subscriptionWrite(
        `pnd_a${n}`,
        `2026-12-09T05:00:0${n}Z`,
        {},
        { purpose: `Write ${n}` },
      ),
    ),
  };
  const { host, root, calls } = await render(list);
  serverAnswering(list, calls, {
    pnd_a1: { status: "applied" },
    pnd_a2: { status: "applied" },
  });
  const card = host.querySelector('[data-source="connector_write"]');
  await act(async () => buttonNamed(card, "Allow all 2").click());
  assert.deepEqual(
    calls
      .filter((call) => /decide$/.test(call.path))
      .map((call) => [call.path.split("/").at(-2), call.body.allow]),
    [
      ["pnd_a1", true],
      ["pnd_a2", true],
    ],
  );
  assert.equal(card.querySelectorAll("li[data-write-id]").length, 2);
  assert.equal(
    [...card.querySelectorAll("[role=status]")].filter(
      (el) => el.textContent === "Allowed — sent",
    ).length,
    2,
  );
  await act(async () => root.unmount());
  host.remove();
});

test("a single write is titled by what it does and keeps its outcome after the answer (DEV-412)", async () => {
  const withPurpose = subscriptionWrite(
    "pnd_s1",
    "2026-12-09T05:00:01Z",
    {},
    {
      purpose: "Blinklet Pro monthly: update the review note",
      group: undefined,
    },
  );
  const named = subscriptionWrite(
    "pnd_s2",
    "2026-12-09T05:00:02Z",
    {},
    {
      operation: "Update a subscription",
      operationNamed: true,
      targetName: "Blinklet Pro",
      group: undefined,
    },
  );
  const plain = subscriptionWrite(
    "pnd_s3",
    "2026-12-09T05:00:03Z",
    {},
    { group: undefined },
  );
  const resolved = subscriptionWrite(
    "pnd_s4",
    "2026-12-09T05:00:04Z",
    {
      state: "done",
      answer: "failed",
      answerReason: "the connector answered 415",
      resolvedAt: "2026-12-09T05:01:00Z",
    },
    { group: undefined },
  );
  const { host, root } = await render({
    open: 3,
    bySession: {},
    items: [withPurpose, named, plain],
  });
  const titles = [
    ...host.querySelectorAll(
      '[data-source="connector_write"] .fdy-pending-item-title',
    ),
  ].map((el) => el.textContent);
  assert.deepEqual(
    titles.sort(),
    [
      "Allow this write?",
      "Blinklet Pro monthly: update the review note",
      "Update a subscription · Blinklet Pro",
    ].sort(),
  );
  await act(async () => root.unmount());
  host.remove();
  const { connectorWriteOutcome } =
    await import("../src/features/pending/connector-write-view.ts");
  assert.deepEqual(connectorWriteOutcome(resolved), {
    status: "failed",
    error: "the connector answered 415",
  });
  assert.equal(
    connectorWriteOutcome({ ...resolved, answeredBy: "assistant" }),
    undefined,
  );
});

test("an item in trouble is answered from its card like an item wait: warning tone, its reason, a reply to whoever follows the item", async () => {
  assert.equal(pendingReplyRoute({ source: "item_attention" }), "answer");
  assert.equal(
    pendingReplyRoute({ source: "item_attention", sessionId: "sess_holder" }),
    "answer",
  );
  assert.equal(
    pendingReplyHintKey({ source: "item_attention", sessionId: "sess_holder" }),
    "item.itemReplyHint",
  );
  const { host, root, calls } = await render({
    open: 1,
    bySession: {},
    items: [
      item({
        source: "item_attention",
        rule: "holder_failed",
        sessionId: "sess_holder",
        itemId: "pai_1",
        itemText: "Grade the essays",
        title: "Grade the essays",
        context: "Grade the essays",
        excerpt:
          "The conversation following this item failed its last turn. A new item conversation was started for it, and it is still not back on track.",
      }),
    ],
  });
  try {
    const card = host.querySelector('[data-source="item_attention"]');
    assert.ok(card, "the card");
    assert.ok(card.querySelector(".fdy-icon-box-warn"), "warning tone");
    assert.match(card.textContent, /An item needs a look · Run failed/);
    assert.match(card.textContent, /A new item conversation was started/);
    await act(async () => buttonNamed(card, "Reply").click());
    assert.match(card.textContent, /session following this item/);
    await typeInto(card.querySelector("textarea"), "Use the older model.");
    await act(async () => sendButton(card).click());
    const answer = calls.find((call) => call.path.endsWith("/pnd_1/answer"));
    assert.deepEqual(answer?.body, { text: "Use the older model." });
    assert.equal(
      calls.some((call) => call.path.includes("/queue")),
      false,
      "the reply is not a chat message to the failed holder",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
