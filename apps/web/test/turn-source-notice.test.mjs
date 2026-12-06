import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./bundler-resolve.mjs", import.meta.url);

const { i18n } = await import("../src/i18n/index.ts");
const { sourceBody, turnSource } =
  await import("../src/components/conversation/turn-source.ts");
const { TurnSourceRow } =
  await import("../src/components/conversation/turn-source-row.tsx");

// The prompt is the frame written for the model; the page reads only the
// fields the server set on the source.
const notice = (text, source) => ({
  id: "input_notice",
  role: "user",
  text,
  at: "2026-11-24T03:35:00.000Z",
  inputSource: { kind: "foundry_notice", ...source },
});

const render = (message) =>
  renderToStaticMarkup(
    createElement(TurnSourceRow, { message, source: turnSource(message) }),
  );

const inChinese = async (check) => {
  await i18n.changeLanguage("zh-CN");
  try {
    await check();
  } finally {
    await i18n.changeLanguage("en");
  }
};

test("an answer the person gave shows as theirs, in their language, from the source's fields", () =>
  inChinese(() => {
    const question = "明天下午的周会要不要取消？\n“周会”指 3 点那个";
    const answer = notice("whatever the frame says", {
      noticeKind: "question_answer",
      question,
      personWords: "照常",
    });
    const source = turnSource(answer);
    assert.equal(source.kind, "notice");
    assert.equal(source.relay, "question_answer");
    assert.equal(source.title, "明天下午的周会要不要取消？");
    // The whole question under the expansion.
    assert.equal(source.detail, question);
    assert.equal(sourceBody(answer), "照常");
    const markup = render(answer);
    assert.match(markup, /你回答了：明天下午的周会要不要取消？/);
    assert.match(markup, />照常</);
    assert.doesNotMatch(markup, /Foundry|whatever the frame says/);
  }));

test("a decision note relays only the person's words", () =>
  inChinese(() => {
    const note = notice("frame", {
      noticeKind: "decision_note",
      question: "Delete old-draft.txt?",
      personWords: "先确认没有别的引用",
    });
    assert.equal(turnSource(note).relay, "decision_note");
    assert.equal(sourceBody(note), "先确认没有别的引用");
    assert.match(render(note), /你补充了说明：Delete old-draft.txt\?/);
    // Without a subject the label stands alone.
    const bare = notice("frame", {
      noticeKind: "decision_note",
      personWords: "先确认",
    });
    assert.match(render(bare), /你补充了说明</);
  }));

test("older typed notices get a localized label without rendering the historical frame", () => {
  const legacy = notice(
    '[Foundry] the person answered your question "Q".\nTheir answer:\nA',
    { noticeKind: "question_answer" },
  );
  assert.equal(turnSource(legacy).relay, undefined);
  assert.match(render(legacy), /You answered a question/);
  assert.doesNotMatch(render(legacy), /the person answered|Their answer/);
  const reminder = notice("[Foundry] 提醒：交周报", {
    noticeKind: "reminder",
    personWords: "ignored",
  });
  assert.equal(turnSource(reminder).relay, undefined);
});

test("a tracked chat shows a localized link and outcome without the model's fact", () =>
  inChinese(() => {
    const message = {
      ...notice(
        "[Foundry] The person linked this existing chat to the item for follow-up.\nChat: sess_linked\nStatus: completed\nTurn: turn_private\n(Foundry kept this on item pai_private.)",
        { noticeKind: "tracked_chat", sessionId: "sess_linked" },
      ),
      trackedChat: { title: "核对样例清单", href: "/chats/sess_linked" },
    };
    assert.equal(sourceBody(message), "");
    const markup = render(message);
    assert.match(
      markup,
      /你把对话「<a [^>]*href="\/chats\/sess_linked"[^>]*>核对样例清单<\/a>」交给助理跟进/,
    );
    assert.match(markup, /已完成/);
    assert.doesNotMatch(
      markup,
      /The person|turn_private|pai_private|Foundry 通知/,
    );
    assert.match(message.text, /Turn: turn_private/);
  }));

test("a tracked chat with no visible link shows a short localized fallback", () =>
  inChinese(() => {
    const message = notice(
      "[Foundry] A chat the person linked to the item ended a turn.\nChat: sess_private\nStatus: failed\nTurn: turn_private",
      { noticeKind: "tracked_chat", sessionId: "sess_private" },
    );
    const markup = render(message);
    assert.match(markup, /关联对话结束了一轮/);
    assert.doesNotMatch(markup, /sess_private|turn_private|href=/);
  }));

const notices = [
  ["item_idle", "No active helper", "暂无帮手在处理"],
  ["item_handover", "Follow-up moved", "已转交另一段对话跟进"],
  ["helper_quiet", "No recent progress", "帮手暂未汇报进展"],
  ["helper_stuck", "Helper is stuck", "帮手遇到阻塞"],
  ["helper_unreachable", "cannot reach its model", "帮手无法连接模型服务"],
  ["device_back", "Device back online", "设备已重新上线"],
  ["write_refused_offline", "Write was refused", "设备离线时写入被拒绝"],
  [
    "helper_waited_for_device",
    "Helper waited for the device",
    "帮手曾等待设备上线",
  ],
  ["helper_can_start", "Helper can start now", "帮手现在可以开始"],
  [
    "helper_failed_offline",
    "Helper failed while the device was offline",
    "设备离线期间帮手执行失败",
  ],
  ["turn_interrupted", "Turn interrupted", "对话回合已中断"],
  ["operation_queued", "Dispatch queued", "派发已排队"],
  ["operation_started", "Dispatched", "已派发"],
  ["helper_question", "waiting for an answer", "帮手正在等候答复"],
  ["helper_approval", "requested approval", "帮手正在等候审批"],
  ["channel_item", "New request", "消息渠道有新请求"],
  ["proposal_accepted", "Approved", "已批准"],
  ["proposal_declined", "Declined", "已拒绝"],
  ["proposal_applied", "Approved action completed", "已完成获批操作"],
  ["proposal_failed", "Approved action failed", "获批操作执行失败"],
  ["session_alert", "execution failed", "帮手执行失败"],
  ["session_alert_canceled", "Helper canceled", "帮手已取消"],
  ["session_alert_blocked", "Helper is blocked", "帮手遇到阻塞"],
  [
    "session_alert_waiting_for_slot",
    "Waiting for an execution slot",
    "正在等待执行名额",
  ],
  [
    "session_alert_device_offline",
    "Waiting for the device to reconnect",
    "正在等待设备重新上线",
  ],
  [
    "session_alert_model_quota_exhausted",
    "Model quota exhausted",
    "模型额度已用尽",
  ],
  ["relayed_question", "Helper asked a question", "帮手提出了问题"],
  ["relayed_approval", "Helper requested approval", "帮手请求审批"],
  ["reminder", "Reminder due", "提醒已到时间"],
  ["digest", "Daily digest", "每日摘要"],
];

for (const [kind, en, zh] of notices) {
  test(`shows ${kind} in both locales without rendering the fact`, async () => {
    const ref = kind.startsWith("item_")
      ? { itemId: "pai_reference" }
      : kind === "channel_item"
        ? { pendingItemId: "pnd_reference" }
        : { sessionId: "sess_reference", workspaceId: "ws_reference" };
    const message = notice("[Foundry] Raw fact\nTurn: secret-turn", {
      noticeKind: kind,
      notices: [{ kind, title: "Weekly release review", ...ref }],
    });
    for (const [language, label] of [
      ["en", en],
      ["zh-CN", zh],
    ]) {
      await i18n.changeLanguage(language);
      try {
        const markup = render(message);
        assert.ok(markup.includes(label), kind);
        assert.match(
          markup,
          /<a [^>]*href="[^"]*reference[^"]*"[^>]*>Weekly release review<\/a>/,
        );
        assert.doesNotMatch(markup, /Raw fact|secret-turn|>\w+_reference</);
      } finally {
        await i18n.changeLanguage("en");
      }
    }
    assert.equal(message.text, "[Foundry] Raw fact\nTurn: secret-turn");
  });
}

test("a mixed batch shows each entry and the helper's answer without the carrier prose", () => {
  const message = notice("Foundry held messages … model-only prose", {
    noticeKind: "inbox_batch",
    notices: [
      { kind: "item_idle", title: "Release checklist", itemId: "pai_release" },
      {
        kind: "report_completed",
        title: "Verify the changelog",
        sessionId: "sess_helper",
        body: "Every link passed.",
      },
    ],
  });
  const markup = render(message);
  assert.match(markup, /Received updates/);
  assert.match(markup, /No active helper/);
  assert.match(markup, /Helper finished a turn/);
  assert.match(markup, /Every link passed/);
  assert.doesNotMatch(markup, /model-only prose/);
});

test("legacy and steered notices still use the system row", () => {
  const message = {
    ...notice("Foundry alert: session sess_private failed.", {}),
    inputSource: undefined,
  };
  assert.match(render(message), /Helper execution failed/);
  assert.doesNotMatch(render(message), /sess_private/);
  const steered = {
    ...notice("[Foundry] Raw fact", { noticeKind: "item_idle" }),
    steered: true,
  };
  assert.match(render(steered), /No active helper/);
});

test("legacy helper reports show a source without uncovering the raw report", () => {
  const message = {
    ...notice("Foundry report: session sess_private ran a turn.", {}),
    inputSource: { kind: "session", sessionId: "sess_private" },
  };
  assert.equal(turnSource(message).kind, "report");
  assert.match(render(message), /reported/);
  assert.doesNotMatch(render(message), /session sess_private ran/);
});
