import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { installScopedDom } from "./harness/dom.mjs";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const summary = {
  kind: "file",
  ref: "recon/_work/hive_audit_1214/SUMMARY.md",
  label: "最终梳理报告 SUMMARY.md",
  workspaceId: "ws_bd913f81-fcf0-41e4-8d14-1ff1bdb7151a",
};

const item = {
  id: "pai_0fb463192b504ff1a555797a374f9bcd",
  text: "梳理 A 项目全量 DB dump 入 Hive 方案",
  helpers: [],
  plan: { workRefs: [] },
};

/** A page whose fetch answers `routes(url)` and records each request. */
async function setup(t, routes = () => undefined) {
  const calls = [];
  const dom = await installScopedDom(t, {
    fetch: async (input) => {
      const url = new URL(String(input), "https://foundry.example");
      calls.push(`${url.pathname}${url.search}`);
      return routes(url) ?? json({ error: "not found" }, 404);
    },
  });
  return { ...dom, calls };
}

const buttonNamed = (root, name) =>
  [...root.querySelectorAll("button")].find(
    (button) =>
      button.getAttribute("aria-label") === name ||
      button.textContent.trim() === name,
  );

test("a file reference shows its label and opens the page's file panel", async (t) => {
  const dom = await setup(t);
  const { ItemReference } =
    await import("../src/features/personal-agent/item-deliverable-presentation.tsx");
  const { WorkspaceFileOpenerProvider } =
    await import("../src/components/workspace/workspace-file-preview.tsx");
  const opened = [];
  const { container } = await dom.mount(
    createElement(
      WorkspaceFileOpenerProvider,
      { open: (target, trigger) => opened.push({ target, trigger }) },
      createElement(ItemReference, { value: summary, item }),
    ),
  );
  const button = buttonNamed(container, "Open 最终梳理报告 SUMMARY.md");
  assert.ok(button, "the label names the control");
  assert.match(button.textContent, /最终梳理报告 SUMMARY\.md/);
  assert.equal(button.getAttribute("title"), summary.ref);
  await act(async () => button.click());
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].target, {
    workspaceId: summary.workspaceId,
    path: summary.ref,
    label: summary.label,
  });
  assert.equal(opened[0].trigger, button);
});

test("inside a dialog a file opens in a dialog of its own, not the page's panel behind it", async (t) => {
  const dom = await setup(t, (url) =>
    url.pathname === "/api/workspace-files/read"
      ? json({
          workspaceId: url.searchParams.get("workspaceId"),
          path: url.searchParams.get("path"),
          content: "# 报告\n\n正文",
          truncated: false,
        })
      : undefined,
  );
  const { WorkspaceFileButton, WorkspaceFileOpenerProvider } =
    await import("../src/components/workspace/workspace-file-preview.tsx");
  const opened = [];
  const { container } = await dom.mount(
    createElement(
      WorkspaceFileOpenerProvider,
      { open: (target) => opened.push(target) },
      createElement(
        "div",
        { role: "dialog", "aria-label": "Needs you" },
        createElement(WorkspaceFileButton, {
          chip: true,
          target: {
            workspaceId: summary.workspaceId,
            path: summary.ref,
            label: summary.label,
          },
        }),
      ),
    ),
    { radix: true },
  );
  await act(async () =>
    buttonNamed(container, "Open 最终梳理报告 SUMMARY.md").click(),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(opened.length, 0, "the page's panel behind the dialog was used");
  const dialogs = [...dom.document.querySelectorAll('[role="dialog"]')];
  assert.ok(
    dialogs.some(
      (dialog) => dialog.querySelector("h1")?.textContent === "报告",
    ),
    "the preview dialog opens on top",
  );
  await act(async () =>
    dom.document.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  assert.ok(
    ![...dom.document.querySelectorAll('[role="dialog"]')].some(
      (dialog) => dialog.querySelector("h1")?.textContent === "报告",
    ),
    "Escape closes the preview",
  );
});

test("a file reference without a workspace keeps its label as text", async (t) => {
  const dom = await setup(t);
  const { ItemReference } =
    await import("../src/features/personal-agent/item-deliverable-presentation.tsx");
  const { container } = await dom.mount(
    createElement(ItemReference, {
      value: { ...summary, workspaceId: undefined },
      item,
    }),
  );
  assert.equal(container.querySelector("button"), null);
  const text = container.querySelector("span");
  assert.equal(text.textContent, summary.label);
  assert.equal(text.getAttribute("title"), summary.ref);
});

test("a deliverable's sidebar row lists its documents, not its sessions", async (t) => {
  const dom = await setup(t);
  const { DeliverableDocuments } =
    await import("../src/features/personal-agent/item-deliverable-presentation.tsx");
  const { WorkspaceFileOpenerProvider } =
    await import("../src/components/workspace/workspace-file-preview.tsx");
  const opened = [];
  const { container } = await dom.mount(
    createElement(
      WorkspaceFileOpenerProvider,
      { open: (target) => opened.push(target) },
      createElement(DeliverableDocuments, {
        value: {
          id: "d1",
          text: "最终梳理报告",
          doneWhen: "已核查",
          state: "delivered",
          refs: [
            { kind: "session", ref: "sess_1797237107894097657" },
            summary,
            { kind: "url", ref: "https://example.com/doc", label: "在线文档" },
            summary,
          ],
        },
      }),
    ),
  );
  const group = container.querySelector('[role="group"]');
  assert.equal(group.getAttribute("aria-label"), "2 documents");
  assert.match(group.textContent, /最终梳理报告 SUMMARY\.md/);
  const link = group.querySelector("a");
  assert.equal(link.getAttribute("href"), "https://example.com/doc");
  assert.equal(link.textContent, "在线文档");
  assert.doesNotMatch(group.innerHTML, /sess_1797237107894097657/);
  await act(async () =>
    buttonNamed(container, "Open 最终梳理报告 SUMMARY.md").click(),
  );
  assert.equal(opened[0].path, summary.ref);
});

test("a deliverable without documents adds nothing under its row", async (t) => {
  const dom = await setup(t);
  const { DeliverableDocuments } =
    await import("../src/features/personal-agent/item-deliverable-presentation.tsx");
  const { container } = await dom.mount(
    createElement(DeliverableDocuments, {
      value: {
        id: "d1",
        text: "x",
        doneWhen: "y",
        state: "in_progress",
        refs: [{ kind: "session", ref: "sess_1" }],
      },
    }),
  );
  assert.equal(container.innerHTML, "");
});

test("outside the Item page a file opens in a dialog read from its device", async (t) => {
  const dom = await setup(t, (url) =>
    url.pathname === "/api/workspace-files/read"
      ? json({
          workspaceId: url.searchParams.get("workspaceId"),
          path: url.searchParams.get("path"),
          content: "# CN6→CN1 Hive 链路\n\n离线走华北6 落表，再同步华北1。",
          truncated: false,
        })
      : undefined,
  );
  const { WorkspaceFileButton } =
    await import("../src/components/workspace/workspace-file-preview.tsx");
  const { container } = await dom.mount(
    createElement(WorkspaceFileButton, {
      chip: true,
      target: {
        workspaceId: summary.workspaceId,
        path: summary.ref,
        label: summary.label,
      },
    }),
    { radix: true },
  );
  await act(async () =>
    buttonNamed(container, "Open 最终梳理报告 SUMMARY.md").click(),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const dialog = dom.document.querySelector('[role="dialog"]');
  assert.ok(dialog, "a dialog opens");
  assert.match(dialog.textContent, /最终梳理报告 SUMMARY\.md/);
  assert.equal(dialog.querySelector("h1")?.textContent, "CN6→CN1 Hive 链路");
  assert.match(dialog.textContent, /离线走华北6 落表/);
  assert.deepEqual(dom.calls, [
    `/api/workspace-files/read?path=${encodeURIComponent(summary.ref)}&workspaceId=${summary.workspaceId}`,
  ]);
});

test("a question card's background is readable and its documents come first", async (t) => {
  const dom = await setup(t);
  const { PendingQuestionContent } =
    await import("../src/features/pending/pending-question-card.tsx");
  const context = [
    "A 项目全量 DB dump 入 Hive 梳理已完成（只读核查，未改在线文档、未发消息）。",
    "1. CN6→CN1 传闻成立：离线在华北6 落表 + Auto Replica 同步华北1。",
    "2. 华北1 需要库管建同名库，并补报存储配额。",
    "3. 表清单交数据平台升级，升级不可回退。",
    "4. 抽奖侧五项细节待确认，草稿已备好未发送。",
    "5. 实时链路继续走华北1 消息队列。",
    "6. 两件急事建议尽快处理。",
    "请先看报告再决定下面的问题。",
  ].join("\n");
  const { container } = await dom.mount(
    createElement(
      PendingQuestionContent,
      {
        compact: false,
        meta: null,
        item: {
          id: "pnd_1",
          workspaceId: summary.workspaceId,
          source: "assistant_question",
          state: "open",
          title: "核心收归方案是否按推荐口径推进？",
          excerpt: "核心收归方案是否按推荐口径推进？",
          context,
          occurrences: 1,
          createdAt: "2026-12-14T08:48:50Z",
          updatedAt: "2026-12-14T08:48:50Z",
          refs: [
            summary,
            summary,
            {
              kind: "file",
              ref: "recon/_work/hive_audit_1214/MSG_DRAFTS.md",
              label: "5 条待发飞书沟通草稿",
              workspaceId: summary.workspaceId,
            },
          ],
        },
      },
      null,
    ),
  );
  const background = container.querySelector(
    ".fdy-pending-question-background",
  );
  // Every line of the background fits the clamp: nothing is cut at rest.
  const clamp = Number(
    /(?:^|\s)line-clamp-(\d+)(?:\s|$)/.exec(background.className)?.[1] ??
      Infinity,
  );
  assert.ok(
    clamp >= context.split("\n").length,
    `clamp ${clamp} cuts a ${context.split("\n").length}-line background`,
  );
  assert.match(background.textContent, /请先看报告再决定下面的问题/);
  const group = container.querySelector('[role="group"]');
  assert.equal(group.getAttribute("aria-label"), "Read first");
  const files = group.querySelectorAll("button");
  assert.equal(files.length, 2, "the same document shows once");
  assert.equal(
    files[1].getAttribute("title"),
    "recon/_work/hive_audit_1214/MSG_DRAFTS.md",
  );
});

test("a question card without documents shows no documents row", async (t) => {
  const dom = await setup(t);
  const { PendingQuestionContent } =
    await import("../src/features/pending/pending-question-card.tsx");
  const { container } = await dom.mount(
    createElement(
      PendingQuestionContent,
      {
        compact: false,
        meta: null,
        item: {
          id: "pnd_2",
          workspaceId: summary.workspaceId,
          source: "assistant_question",
          state: "open",
          title: "先做方案一还是方案二？",
          excerpt: "先做方案一还是方案二？",
          context: "方案一快但要停机；方案二慢但不停机。",
          occurrences: 1,
          createdAt: "2026-12-14T08:48:50Z",
          updatedAt: "2026-12-14T08:48:50Z",
        },
      },
      null,
    ),
  );
  assert.match(container.textContent, /方案二慢但不停机/);
  assert.equal(
    container.querySelector('[role="group"][aria-label="Read first"]'),
    null,
  );
  assert.equal(container.querySelectorAll("button[title]").length, 0);
});

test("a question card links the reply of the turn that asked; an old card does not", async (t) => {
  const dom = await setup(t);
  const { PendingQuestionContent } =
    await import("../src/features/pending/pending-question-card.tsx");
  const card = (fields) =>
    dom.mount(
      createElement(
        PendingQuestionContent,
        {
          compact: false,
          meta: null,
          item: {
            id: "pnd_3",
            workspaceId: summary.workspaceId,
            source: "assistant_question",
            state: "open",
            title: "选哪个方案？",
            excerpt: "选哪个方案？",
            context: "推荐方案二。",
            occurrences: 1,
            createdAt: "2026-12-14T08:48:50Z",
            updatedAt: "2026-12-14T08:48:50Z",
            ...fields,
          },
        },
        null,
      ),
    );
  const linked = await card({ sessionId: "sess_ask", askedInputId: "in_1" });
  assert.ok(buttonNamed(linked.container, "See the reply"));
  const old = await card({ sessionId: "sess_ask" });
  assert.equal(buttonNamed(old.container, "See the reply"), undefined);
});

test("a helper's long report expands to its full answer in place", async (t) => {
  const full = `## 1. 结论\n\n${"离线走华北6 落表，再 Auto Replica 同步华北1。".repeat(100)}\n\n## 5. 产物\n\n全部在 recon/_work/hive_audit_1214/ 下。`;
  const dom = await setup(t, (url) =>
    url.pathname === "/api/agent-sessions/sess_helper/answer"
      ? json({ text: full, at: "2026-12-14T08:46:29Z" })
      : undefined,
  );
  const { turnSource } =
    await import("../src/components/conversation/turn-source.ts");
  const { TurnSourceRow } =
    await import("../src/components/conversation/turn-source-row.tsx");
  const message = {
    id: "input_report",
    role: "user",
    text: "Foundry report: finished",
    at: "2026-12-14T08:46:30.000Z",
    inputSource: {
      kind: "child_report",
      sessionId: "sess_helper",
      title: "梳理 A 项目全量 DB dump 入 Hive 方案",
      status: "completed",
      response: `${full.slice(0, 1499)}…`,
    },
  };
  const { container } = await dom.mount(
    createElement(TurnSourceRow, { message, source: turnSource(message) }),
  );
  assert.doesNotMatch(container.textContent, /全部在 recon/);
  const toggle = buttonNamed(container, "Show full report");
  assert.ok(toggle);
  await act(async () => toggle.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(dom.calls.length, 1);
  assert.match(
    dom.calls[0],
    /^\/api\/agent-sessions\/sess_helper\/answer\?at=2026-12-14T08%3A46%3A30\.000Z$/,
  );
  assert.match(
    container.textContent,
    /全部在 recon\/_work\/hive_audit_1214\/ 下/,
  );
  assert.ok(container.querySelector('[data-full-report="true"]'));
  await act(async () => buttonNamed(container, "Hide full report").click());
  assert.ok(buttonNamed(container, "Show full report"));
  assert.equal(container.querySelector('[data-full-report="true"]'), null);
});

test("a report that names the helper's turn reads that turn's answer exactly", async (t) => {
  const full = `${"同一个帮手 30 秒内连回两次，展开的必须是这一轮。".repeat(80)}\n\n这一轮的结尾。`;
  const dom = await setup(t, (url) =>
    url.pathname === "/api/agent-sessions/sess_helper/answer"
      ? json({ text: full, at: "2026-12-14T08:46:29Z" })
      : undefined,
  );
  const { turnSource } =
    await import("../src/components/conversation/turn-source.ts");
  const { TurnSourceRow } =
    await import("../src/components/conversation/turn-source-row.tsx");
  const message = {
    id: "input_report_turn",
    role: "user",
    text: "Foundry report: finished",
    at: "2026-12-14T08:46:30.000Z",
    inputSource: {
      kind: "child_report",
      sessionId: "sess_helper",
      inputId: "in_helper_turn_1",
      title: "帮手",
      status: "completed",
      response: `${full.slice(0, 1499)}…`,
    },
  };
  const { container } = await dom.mount(
    createElement(TurnSourceRow, { message, source: turnSource(message) }),
  );
  await act(async () => buttonNamed(container, "Show full report").click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(dom.calls, [
    "/api/agent-sessions/sess_helper/answer?inputId=in_helper_turn_1",
  ]);
  assert.match(container.textContent, /这一轮的结尾/);
});

test("a short complete report has no full-report toggle", async (t) => {
  const dom = await setup(t);
  const { turnSource } =
    await import("../src/components/conversation/turn-source.ts");
  const { TurnSourceRow } =
    await import("../src/components/conversation/turn-source-row.tsx");
  const message = {
    id: "input_report",
    role: "user",
    text: "Foundry report: finished",
    at: "2026-12-14T08:46:30.000Z",
    inputSource: {
      kind: "child_report",
      sessionId: "sess_helper",
      title: "Helper",
      status: "completed",
      response: "Done.",
    },
  };
  const { container } = await dom.mount(
    createElement(TurnSourceRow, { message, source: turnSource(message) }),
  );
  assert.equal(buttonNamed(container, "Show full report"), undefined);
  assert.equal(dom.calls.length, 0);
});

const reportMessage = (fields = {}) => ({
  id: "input_report",
  role: "user",
  text: "Foundry report: finished",
  at: "2026-12-14T08:46:30.000Z",
  inputSource: {
    kind: "child_report",
    sessionId: "sess_helper",
    title: "Helper",
    status: "completed",
    response: `${"很长的报告。".repeat(300)}…`,
  },
  ...fields,
});

async function mountRow(dom, message) {
  const { turnSource } =
    await import("../src/components/conversation/turn-source.ts");
  const { TurnSourceRow } =
    await import("../src/components/conversation/turn-source-row.tsx");
  return dom.mount(
    createElement(TurnSourceRow, { message, source: turnSource(message) }),
  );
}

const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

test("a full report that is gone says so, without a retry", async (t) => {
  const dom = await setup(t, (url) =>
    url.pathname === "/api/agent-sessions/sess_helper/answer"
      ? json({ error: "no answer of this session at that time" }, 404)
      : undefined,
  );
  const { container } = await mountRow(dom, reportMessage());
  await act(async () => buttonNamed(container, "Show full report").click());
  await settle();
  assert.match(
    container.textContent,
    /The full report is no longer available\./,
  );
  assert.doesNotMatch(container.textContent, /Could not load the full report/);
  assert.equal(buttonNamed(container, "Retry"), undefined);
});

test("a full report that failed to load offers a retry that reads it again", async (t) => {
  let attempts = 0;
  const dom = await setup(t, (url) => {
    if (url.pathname !== "/api/agent-sessions/sess_helper/answer")
      return undefined;
    attempts += 1;
    return attempts === 1
      ? json({ error: "upstream unavailable" }, 500)
      : json({
          text: "## 全文\n\n第二次读到了完整报告。",
          at: "2026-12-14T08:46:29Z",
        });
  });
  const { container } = await mountRow(dom, reportMessage());
  await act(async () => buttonNamed(container, "Show full report").click());
  await settle();
  assert.match(container.textContent, /Could not load the full report\./);
  assert.doesNotMatch(container.textContent, /no longer available/);
  const retry = buttonNamed(container, "Retry");
  assert.ok(retry, "a failed read offers a retry");
  await act(async () => retry.click());
  await settle();
  assert.equal(attempts, 2);
  assert.match(container.textContent, /第二次读到了完整报告/);
  assert.ok(container.querySelector('[data-full-report="true"]'));
});

test("only a helper's report row with a known session offers the full report", async (t) => {
  const dom = await setup(t);
  const long = `${"另一个会话发来的很长的消息。".repeat(200)}`;
  const rows = [
    // A report whose sender is not known: nothing to read the whole from.
    reportMessage({
      inputSource: { ...reportMessage().inputSource, sessionId: undefined },
    }),
    // Another session's message, as long.
    {
      id: "input_session",
      role: "user",
      text: long,
      at: "2026-12-14T08:46:30.000Z",
      inputSource: { kind: "session", sessionId: "sess_other", title: "Other" },
    },
    // A Foundry notice with a long body.
    {
      id: "input_notice",
      role: "user",
      text: `[Foundry] ${long}`,
      at: "2026-12-14T08:46:30.000Z",
      inputSource: {
        kind: "foundry_notice",
        noticeKind: "item_idle",
        notices: [
          { kind: "item_idle", itemId: "pai_x", title: "Item", body: long },
        ],
      },
    },
  ];
  for (const message of rows) {
    const { container } = await mountRow(dom, message);
    assert.equal(
      buttonNamed(container, "Show full report"),
      undefined,
      `${message.id} offers a full report`,
    );
  }
  assert.equal(dom.calls.length, 0);
});
