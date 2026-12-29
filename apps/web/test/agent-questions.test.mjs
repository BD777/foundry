// Codex async questions (request_user_input_async, DEV-063): the reply
// envelope Codex's own apps send, the states read from the transcript, and
// the card's keyboard and delivery.
import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";

import { setupDom } from "./harness/dom.mjs";
const { window, createRoot } = await setupDom({
  url: "https://foundry.example/",
  language: null,
  extraKeys: [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLFormElement",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "SubmitEvent",
    "MouseEvent",
    "KeyboardEvent",
  ],
});
await import("../src/i18n/index.ts");
const {
  agentQuestionReplyText,
  parseAgentQuestionReply,
  withAgentQuestionStates,
} = await import("../src/components/conversation/agent-questions.ts");
const { AgentQuestionCard } =
  await import("../src/components/conversation/agent-question-card.tsx");

const questions = [
  {
    title: "Which scope?",
    options: ["Q4 cumulative", "Created in Q4"],
    recommended: [0],
  },
  { title: "Anything else?" },
];

test("the reply uses Codex's envelope and reads back", () => {
  const text = agentQuestionReplyText("call_1", questions, [
    "Created in Q4",
    "",
  ]);
  // The shape Codex's own app sent in a recorded session.
  assert.equal(
    text,
    '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",0]","question":"Which scope?","answer":"Created in Q4"}]\n</send_user_message_question_reply>\n',
  );
  assert.deepEqual(parseAgentQuestionReply(text), [
    {
      itemId: "call_1",
      index: 0,
      question: "Which scope?",
      answer: "Created in Q4",
      noAnswer: false,
      reason: "",
    },
  ]);
  // Codex reads $name and @name as invocations: only the answer's stay raw.
  const mention = agentQuestionReplyText(
    "call_$1",
    [{ title: "Use $prompt or @scope/pkg?" }],
    ["No, use $other"],
  );
  assert.equal(mention.match(/[$@]/g).length, 1);
  assert.match(mention, /"answer":"No, use \$other"/);
  const [read] = parseAgentQuestionReply(mention);
  assert.equal(read.itemId, "call_$1");
  assert.equal(read.question, "Use $prompt or @scope/pkg?");
  assert.equal(parseAgentQuestionReply("plain text"), undefined);
  assert.equal(
    parseAgentQuestionReply(
      "<send_user_message_question_reply>not json</send_user_message_question_reply>",
    ),
    undefined,
  );
});

test("states follow the transcript: waiting, assumed, unanswered, answered", () => {
  const asked = {
    id: "a",
    role: "bot",
    text: "Which scope?",
    questions,
    questionItemId: "call_1",
  };
  const states = (messages, active) =>
    withAgentQuestionStates(messages, active).map(
      (message) => message.questionState,
    );
  assert.deepEqual(states([asked], true), ["waiting"]);
  assert.deepEqual(states([asked], false), ["assumed"]);
  const other = { id: "u", role: "user", text: "Something else" };
  assert.deepEqual(states([asked, other], true), ["unanswered", undefined]);
  const reply = {
    id: "r",
    role: "user",
    text: agentQuestionReplyText("call_1", questions, ["Q4 cumulative", "no"]),
  };
  const answered = withAgentQuestionStates([asked, other, reply], false);
  assert.equal(answered[0].questionState, "answered");
  assert.deepEqual(answered[0].questionAnswers, ["Q4 cumulative", "no"]);
  assert.deepEqual(answered[2].questionReply, [
    { question: "Which scope?", answer: "Q4 cumulative" },
    { question: "Anything else?", answer: "no" },
  ]);
  // A reply that came from another app reads as an answer without its question.
  const alone = withAgentQuestionStates([reply], false);
  assert.equal(alone[0].questionReply.length, 2);
  // Nothing to do: the same array.
  const plain = [other];
  assert.equal(withAgentQuestionStates(plain, true), plain);
});

async function render(props) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(AgentQuestionCard, props)));
  return { container, root };
}

function key(target, value, modifiers) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: value, bubbles: true, ...modifiers }),
  );
}

async function typeAnswer(input, text) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const tabs = (container) => [...container.querySelectorAll('[role="tab"]')];

test("the card header shows its age in the compact format with the full time on hover", async () => {
  const at = new Date(Date.now() - 11 * 3_600_000 - 60_000).toISOString();
  const { container, root } = await render({
    active: false,
    at,
    itemId: "call_1",
    questions,
    state: "answered",
  });
  const time = container.querySelector("time");
  assert.equal(time.textContent, "11h");
  assert.equal(time.getAttribute("datetime"), at);
  assert.ok(time.getAttribute("title"));
  await act(async () => root.unmount());
});

test("the card picks with digits, sends once with Enter and collapses with Esc", async () => {
  const sent = [];
  const { container, root } = await render({
    active: true,
    itemId: "call_1",
    questions,
    state: "waiting",
    onAnswer: async (text, id) => {
      sent.push({ text, id });
      return undefined;
    },
  });
  const radios = [...container.querySelectorAll('input[type="radio"]')];
  // Two options and "Other"; the recommended first one is chosen.
  assert.equal(radios.length, 3);
  assert.equal(radios[0].checked, true);
  await act(async () => key(radios[0], "2"));
  assert.equal(radios[1].checked, true);
  assert.equal(container.querySelector('input:not([type="radio"])'), null);
  await act(async () => key(radios[1], "Enter"));
  assert.equal(sent.length, 0);
  const input = container.querySelector('input:not([type="radio"])');
  assert.equal(document.activeElement, input);
  await typeAnswer(input, "nothing else");
  await act(async () => key(input, "Enter"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "question:call_1");
  assert.deepEqual(
    parseAgentQuestionReply(sent[0].text).map((reply) => reply.answer),
    ["Created in Q4", "nothing else"],
  );
  assert.match(container.textContent, /Answer sent/);
  await act(async () => root.unmount());
});

test("a passed-over question is collapsed and reopens to answer late", async () => {
  const { container, root } = await render({
    active: false,
    itemId: "call_1",
    questions,
    state: "assumed",
    onAnswer: async () => undefined,
  });
  assert.equal(container.querySelector("form"), null);
  assert.match(container.textContent, /Continued on its own assumption/);
  const reopen = [...container.querySelectorAll("button")].find((button) =>
    /Answer/.test(button.textContent),
  );
  await act(async () => reopen.click());
  const form = container.querySelector("form");
  assert.ok(form);
  assert.match(form.textContent, /Starts the agent's next turn/);
  await act(async () => key(form.querySelector("input"), "Escape"));
  assert.equal(container.querySelector("form"), null);
  await act(async () => root.unmount());
});

test("an open question collapses when the turn ends, unless it is being answered", async () => {
  const props = {
    active: true,
    itemId: "call_1",
    questions,
    state: "waiting",
    onAnswer: async () => undefined,
  };
  const { container, root } = await render(props);
  assert.ok(container.querySelector("form"));
  await act(async () =>
    root.render(
      createElement(AgentQuestionCard, {
        ...props,
        active: false,
        state: "assumed",
      }),
    ),
  );
  assert.equal(container.querySelector("form"), null, "collapsed live");
  assert.match(container.textContent, /Continued on its own assumption/);
  // Waiting again, then the turn ends while the person picks an option.
  await act(async () => root.render(createElement(AgentQuestionCard, props)));
  container.querySelector('input[type="radio"]').focus();
  await act(async () =>
    root.render(
      createElement(AgentQuestionCard, {
        ...props,
        active: false,
        state: "assumed",
      }),
    ),
  );
  assert.ok(container.querySelector("form"), "kept open while answering");
  await act(async () => root.unmount());
});

test("Claude's questions: header, option details, several choices, no implied recommendation", async () => {
  const sent = [];
  const claude = [
    {
      title: "Which greeting?",
      header: "Greeting",
      options: ["Hello (Recommended)", "Bonjour"],
      recommended: [0],
      descriptions: ["Plain English", "French"],
      unranked: true,
    },
    {
      title: "Which extras?",
      options: ["Emoji", "Signature"],
      multiSelect: true,
      unranked: true,
    },
  ];
  const { container, root } = await render({
    active: true,
    itemId: "toolu_1",
    questions: claude,
    state: "waiting",
    onAnswer: async (text, id) => {
      sent.push({ text, id });
      return undefined;
    },
  });
  assert.match(container.textContent, /Greeting/);
  assert.match(container.textContent, /Plain English/);
  // Claude names its recommendation in the option. An unranked list gets
  // a badge only when its option supplies that recommendation.
  assert.equal(
    container.querySelectorAll(".fdy-pending-item-recommended").length,
    1,
  );
  assert.doesNotMatch(container.textContent, /\(Recommended\)/);
  const radios = [...container.querySelectorAll('input[type="radio"]')];
  await act(async () => key(radios[0], "2"));
  await act(async () => key(radios[1], "Enter"));
  const boxes = [...container.querySelectorAll('input[type="checkbox"]')];
  // Two options and "Other", none chosen yet.
  assert.equal(boxes.length, 3);
  assert.equal(
    boxes.some((box) => box.checked),
    false,
  );
  await act(async () => key(boxes[0], "1"));
  await act(async () => key(boxes[0], "2"));
  assert.deepEqual(
    boxes.map((box) => box.checked),
    [true, true, false],
  );
  await act(async () => key(boxes[0], "Enter"));
  assert.equal(sent.length, 1);
  assert.deepEqual(
    parseAgentQuestionReply(sent[0].text).map((reply) => reply.answer),
    ["Bonjour", "Emoji, Signature"],
  );
  await act(async () => root.unmount());
});

test("a link in a question opens in a new tab, even right after CJK punctuation", async () => {
  const url =
    "https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=abc&user_code=J7WZ-CV7V";
  const { container, root } = await render({
    active: true,
    itemId: "call_link",
    questions: [
      {
        header: "授权确认",
        title: `请打开以下链接授权，完成后回复“已授权”\n仓库：${url}`,
        options: ["已授权"],
      },
    ],
    state: "waiting",
    onAnswer: async () => undefined,
  });
  const link = container.querySelector(".fdy-chat-question a");
  assert.ok(link, "the URL is a link");
  assert.equal(link.getAttribute("href"), url);
  assert.equal(link.getAttribute("target"), "_blank");
  assert.match(link.getAttribute("rel") ?? "", /noreferrer/);
  assert.equal(tabs(container).length, 0);
  assert.equal(
    container.querySelector("header strong").textContent,
    "授权确认",
  );
  assert.equal(container.textContent.match(/授权确认/g)?.length, 1);
  // The question still names its group of choices.
  const group = container.querySelector("fieldset");
  const title = document.getElementById(group.getAttribute("aria-labelledby"));
  assert.match(title.textContent, /请打开以下链接授权/);
  await act(async () => root.unmount());
});

test("Enter after typing an answer goes to the next question, never sends the rest unseen", async () => {
  const sent = [];
  const three = [
    { title: "Q1?", options: ["A", "B"], recommended: [0] },
    { title: "Q2?", options: ["C", "D"], recommended: [0] },
    { title: "Q3?", options: ["E", "F"], recommended: [0] },
  ];
  const { container, root } = await render({
    active: true,
    itemId: "call_three",
    questions: three,
    state: "waiting",
    onAnswer: async (text) => {
      sent.push(text);
      return undefined;
    },
  });
  assert.match(container.textContent, /Enter goes to the next question/);
  const group = () => container.querySelector("fieldset");
  const otherRadio = group().querySelectorAll('input[type="radio"]')[2];
  await act(async () => otherRadio.click());
  const own = group().querySelector('input:not([type="radio"])');
  await act(async () => own.focus());
  await typeAnswer(own, "my own answer");
  await act(async () => key(own, "Enter", { isComposing: true }));
  assert.equal(document.activeElement, own);
  await act(async () => key(own, "Enter", { metaKey: true }));
  assert.equal(sent.length, 0);
  assert.ok(group().contains(document.activeElement));
  assert.match(group().textContent, /Q2\?/);
  await act(async () => tabs(container)[0].click());
  assert.equal(
    group().querySelector('input:not([type="radio"])').value,
    "my own answer",
  );
  await act(async () => tabs(container)[2].click());
  await act(async () => key(group().querySelector("input"), "Enter"));
  assert.equal(sent.length, 1, "every question was seen: it sends");
  assert.deepEqual(
    parseAgentQuestionReply(sent[0]).map((reply) => reply.answer),
    ["my own answer", "C", "E"],
  );
  await act(async () => root.unmount());
});

test("from the last question, Enter first visits a question not yet seen", async () => {
  const sent = [];
  const { container, root } = await render({
    active: true,
    itemId: "call_skip",
    questions: [
      { title: "Q1?", options: ["A", "B"], recommended: [0] },
      { title: "Q2?", options: ["C", "D"], recommended: [0] },
      { title: "Q3?", options: ["E", "F"], recommended: [0] },
    ],
    state: "waiting",
    onAnswer: async (text) => {
      sent.push(text);
      return undefined;
    },
  });
  await act(async () => tabs(container)[2].click());
  await act(async () =>
    key(container.querySelector("fieldset input"), "Enter"),
  );
  assert.equal(sent.length, 0);
  assert.match(container.querySelector("fieldset").textContent, /Q2\?/);
  assert.equal(tabs(container)[1].getAttribute("aria-selected"), "true");
  assert.ok(
    container.querySelector("fieldset").contains(document.activeElement),
  );
  await act(async () => key(document.activeElement, "Enter"));
  await act(async () => key(document.activeElement, "Enter"));
  assert.equal(sent.length, 1);
  await act(async () => root.unmount());
});

test("step tabs use arrows for focus and Enter for activation", async () => {
  const { container, root } = await render({
    active: true,
    itemId: "call_steps",
    questions,
    state: "waiting",
    onAnswer: async () => undefined,
  });
  const [first, second] = tabs(container);
  assert.equal(first.getAttribute("aria-selected"), "true");
  assert.match(first.textContent, /Answered/);
  assert.doesNotMatch(second.textContent, /Answered/);
  await act(async () => first.focus());
  await act(async () => {
    key(first, "ArrowRight");
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  assert.equal(document.activeElement, second);
  assert.equal(first.getAttribute("aria-selected"), "true");
  // The DOM harness omits the native click generated by Enter on a button.
  await act(async () => {
    key(second, "Enter");
    second.click();
  });
  assert.equal(second.getAttribute("aria-selected"), "true");
  const panel = document.getElementById(second.getAttribute("aria-controls"));
  assert.equal(panel.hidden, false);
  assert.equal(
    document.querySelectorAll('[role="tabpanel"]:not([hidden])').length,
    1,
  );
  await act(async () => root.unmount());
});

test("a child's question that ended its turn waits until a message comes", () => {
  const asked = {
    id: "a",
    role: "bot",
    text: "Which scope?",
    questions,
    questionItemId: "toolu_1",
    questionDelivery: "next_turn",
  };
  const states = (messages, active) =>
    withAgentQuestionStates(messages, active).map(
      (message) => message.questionState,
    );
  assert.deepEqual(states([asked], false), ["waiting"]);
  const other = { id: "u", role: "user", text: "Something else" };
  assert.deepEqual(states([asked, other], false), ["unanswered", undefined]);
});

test("an approval shows the plan and sends the canonical choice", async () => {
  const sent = [];
  const { container, root } = await render({
    active: false,
    itemId: "approval_toolu_p",
    questions: [
      {
        title: "Approve this plan?",
        options: ["Approve", "Deny"],
        unranked: true,
        approval: true,
        detail: "1. Split **the module**",
      },
    ],
    relayed: true,
    state: "waiting",
    onAnswer: async (text, id) => {
      sent.push({ text, id });
      return undefined;
    },
  });
  assert.match(container.textContent, /The agent asks for approval/);
  assert.match(container.textContent, /Approve this plan\?/);
  // The plan renders as Markdown above the choices.
  assert.match(container.innerHTML, /data-streamdown="strong">the module</);
  assert.equal(
    container.querySelector("section").getAttribute("aria-label"),
    "The agent asks for approval",
  );
  assert.match(container.textContent, /Deny and say what to change/);
  assert.match(container.textContent, /was asked too/);
  const radios = [...container.querySelectorAll('input[type="radio"]')];
  assert.equal(radios.length, 3);
  await act(async () => radios[0].click());
  await act(async () => radios[0].focus());
  await act(async () => key(radios[0], "Enter"));
  assert.equal(sent.length, 1);
  assert.deepEqual(
    parseAgentQuestionReply(sent[0].text).map((reply) => reply.answer),
    ["Approve"],
  );
  await act(async () => root.unmount());
});

test("an explicit native recommendation renders a badge and keeps the exact submitted option", async () => {
  const sent = [];
  const { container, root } = await render({
    active: true,
    itemId: "call_recommended",
    questions: [
      {
        title: "请选择下一步",
        options: ["本地验证", "使用测试环境（推荐）"],
        recommended: [1],
        unranked: true,
      },
    ],
    state: "waiting",
    onAnswer: async (text) => {
      sent.push(text);
    },
  });
  try {
    const option = container.querySelector('[aria-label="使用测试环境"]');
    assert.equal(
      option.labels[0].querySelector(".fdy-pending-item-recommended")
        .textContent,
      "Recommended",
    );
    await act(async () => option.click());
    await act(async () =>
      container.querySelector('button[type="submit"]').click(),
    );
    assert.equal(
      parseAgentQuestionReply(sent[0])[0].answer,
      "使用测试环境（推荐）",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
