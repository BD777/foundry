import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./bundler-resolve.mjs", import.meta.url);

const {
  assistantHomeUnread,
  assistantItemDetail,
  assistantItemOperations,
  assistantItemPages,
  assistantItems,
  assistantKnowledge,
  assistantMaintenance,
  assistantOverview,
  assistantWork,
  backgroundTaskOutput,
} = await import("../src/live/resources/index.ts");

const session = (extra) => ({
  id: "chat",
  workspaceId: "ws_other",
  ...extra,
});
const item = (extra) => ({ id: "item", helpers: [], ...extra });
const read = (handler, ...args) => handler?.(...args);

test("the home unread marker follows the server's announcement and the assistant's own answers", () => {
  const { account_data_changed, agent_session_completed } =
    assistantHomeUnread.changedBy;
  assert.equal(
    account_data_changed({ resources: ["assistantUnread"] }),
    "read",
  );
  assert.equal(
    account_data_changed({ resources: ["pendingItems"] }),
    undefined,
  );
  assert.equal(assistantHomeUnread.fallback?.pollMs, undefined);
  assert.equal(assistantHomeUnread.readWhenHidden, true);
  assert.equal(
    agent_session_completed(
      session({ workspaceId: "ws_home", role: "personal_agent" }),
      { assistantId: "a", workspaceId: "ws_home" },
    ),
    "read",
  );
});

test("items read on the server's announcement, and on the sessions their rows name", () => {
  for (const resource of [assistantItems, assistantItemPages]) {
    const held =
      resource === assistantItems
        ? {
            items: [
              item({
                holderSessionId: "holder",
                helpers: [{ sessionId: "helper" }],
              }),
            ],
          }
        : [
            {
              items: [
                item({
                  holderSessionId: "holder",
                  helpers: [{ sessionId: "helper" }],
                }),
              ],
            },
          ];
    const {
      account_data_changed,
      agent_session_completed,
      agent_session_created,
    } = resource.changedBy;
    assert.equal(
      account_data_changed({ resources: ["assistantItems"] }, {}, held),
      "read",
    );
    assert.equal(
      account_data_changed({ resources: ["pendingItems"] }, {}, held),
      "read",
    );
    assert.equal(
      account_data_changed({ resources: ["assistantInbox"] }, {}, held),
      undefined,
    );
    // A chat of the person's own that no row names changes nothing.
    assert.equal(agent_session_completed(session(), {}, held), undefined);
    assert.equal(
      agent_session_completed(session({ id: "holder" }), {}, held),
      "read",
    );
    assert.equal(
      agent_session_completed(session({ id: "helper" }), {}, held),
      "read",
    );
    // A helper the rows' sessions started is theirs; another helper of
    // the account changes nothing.
    assert.equal(
      agent_session_created(session({ parentSessionId: "holder" }), {}, held),
      "read",
    );
    assert.equal(
      agent_session_created(
        session({ parentSessionId: "assistant" }),
        {},
        held,
      ),
      undefined,
    );
    assert.equal(agent_session_created(session(), {}, undefined), undefined);
    // A change naming its items: an answer of an item no row holds moves
    // nothing in; one of a held row, or a change that may move an item, reads.
    assert.equal(
      account_data_changed(
        {
          resources: ["assistantItems"],
          changedItemIds: ["elsewhere"],
          itemsInPlace: true,
        },
        {},
        held,
      ),
      undefined,
    );
    assert.equal(
      account_data_changed(
        {
          resources: ["assistantItems"],
          changedItemIds: ["item"],
          itemsInPlace: true,
        },
        {},
        held,
      ),
      "read",
    );
    assert.equal(
      account_data_changed(
        { resources: ["assistantItems"], changedItemIds: ["elsewhere"] },
        {},
        held,
      ),
      "read",
    );
    // An answer elsewhere and a look at a held row: the mark is applied.
    const change = account_data_changed(
      {
        resources: ["assistantItems", "assistantItemSeen"],
        changedItemIds: ["elsewhere"],
        itemsInPlace: true,
        itemIds: ["item"],
      },
      {},
      held,
    );
    assert.equal(typeof change?.apply, "function");
  }
});

test("an item's detail reads for its own changes and its sessions' turns, not their streamed events", () => {
  const changedBy = assistantItemDetail.changedBy;
  const { account_data_changed, agent_session_completed } = changedBy;
  const params = { itemId: "item" };
  const detail = {
    item: item({
      holderSessionId: "holder",
      helpers: [{ sessionId: "helper" }],
    }),
  };
  assert.equal(changedBy.agent_session_event, undefined);
  assert.equal(
    agent_session_completed(session({ id: "helper" }), params, detail),
    "read",
  );
  assert.equal(
    agent_session_completed(
      session({ id: "child", parentSessionId: "holder" }),
      params,
      detail,
    ),
    "read",
  );
  // Another item's helper, anywhere in the account, reads nothing.
  assert.equal(
    agent_session_completed(
      session({ id: "other", parentSessionId: "someone" }),
      params,
      detail,
    ),
    undefined,
  );
  assert.equal(
    account_data_changed({ resources: ["assistantItems"] }, params, detail),
    "read",
  );
  assert.equal(
    account_data_changed(
      { resources: ["assistantItems"], changedItemIds: ["other"] },
      params,
      detail,
    ),
    undefined,
  );
  assert.equal(
    account_data_changed(
      { resources: ["assistantItems"], changedItemIds: ["item", "other"] },
      params,
      detail,
    ),
    "read",
  );
  assert.equal(assistantItemDetail.readDelayMs, 400);
});

test("an item's runs read only for a change of its own runs", () => {
  const { account_data_changed } = assistantItemOperations.changedBy;
  const params = { assistantId: "a", itemId: "item" };
  assert.equal(
    account_data_changed({ resources: ["assistantOperations"] }, params),
    "read",
  );
  assert.equal(
    account_data_changed(
      { resources: ["assistantOperations"], changedItemIds: ["other"] },
      params,
    ),
    undefined,
  );
  assert.equal(
    account_data_changed(
      { resources: ["assistantOperations"], changedItemIds: ["item"] },
      params,
    ),
    "read",
  );
  assert.equal(
    account_data_changed({ resources: ["assistantItems"] }, params),
    undefined,
  );
});

test("the overview and the work follow the home workspace and helper sessions", () => {
  const overview = { agent: { workspaceId: "ws_home" } };
  const work = { tasks: [{ sessionId: "task" }], proposals: [] };
  const params = { assistantId: "a", workspaceId: "ws_home" };
  const overviewChange = assistantOverview.changedBy.agent_session_started;
  assert.equal(
    overviewChange(session({ workspaceId: "ws_home" }), {}, overview),
    "read",
  );
  assert.equal(
    overviewChange(session({ parentSessionId: "p" }), {}, overview),
    "read",
  );
  assert.equal(overviewChange(session(), {}, overview), undefined);
  assert.equal(
    overviewChange(session(), {}, { homeDeviceOnline: true }),
    undefined,
  );
  const workChange = assistantWork.changedBy.agent_session_blocked;
  assert.equal(
    workChange(session({ workspaceId: "ws_home" }), params, work),
    "read",
  );
  assert.equal(workChange(session({ id: "task" }), params, work), "read");
  assert.equal(workChange(session(), params, work), undefined);
  assert.equal(
    workChange(
      session({ workspaceId: "" }),
      { ...params, workspaceId: "" },
      work,
    ),
    undefined,
    "no home workspace known yet",
  );
});

test("settings poll only while something is moving", () => {
  const poll = (resource, data) => ({
    pollMs: resource.fallback.pollMs,
    on: resource.fallback.while?.(data) ?? true,
  });
  assert.deepEqual(poll(assistantMaintenance, [{ status: "running" }]), {
    pollMs: 10_000,
    on: true,
  });
  assert.equal(poll(assistantMaintenance, [{ status: "complete" }]).on, false);
  const idle = {
    vaults: [{ state: "ready" }],
    jobs: [{ status: "done" }],
    publications: [],
    moves: [{ state: "complete" }],
    cleanup: [{ state: "complete" }],
    entries: [],
  };
  assert.equal(poll(assistantKnowledge, idle).pollMs, 3_000);
  assert.equal(poll(assistantKnowledge, idle).on, false);
  assert.equal(
    poll(assistantKnowledge, { ...idle, vaults: [{ state: "waiting" }] }).on,
    true,
  );
});

test("a background log polls by what the device does", () => {
  const poll = backgroundTaskOutput.fallback.pollMs;
  const output = { running: true, following: false, membersOnly: false };
  assert.equal(poll(output), 5_000);
  assert.equal(poll({ ...output, following: true }), 25_000);
  assert.equal(poll({ ...output, running: false }), undefined);
  assert.equal(poll({ ...output, membersOnly: true }), undefined);
  assert.equal(poll(undefined), undefined);
  const change = backgroundTaskOutput.changedBy.background_task_output_changed;
  const params = { sessionId: "s", taskId: "t", running: true };
  assert.equal(change({ sessionId: "s", taskId: "t" }, params), "read");
  assert.equal(change({ sessionId: "s", taskId: "u" }, params), undefined);
  assert.equal(
    change({ sessionId: "s", taskId: "t" }, { ...params, running: false }),
    undefined,
  );
});

test("a paged list read again keeps as many pages as it holds", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input), "http://localhost");
    const offset = Number(url.searchParams.get("offset"));
    asked.push(offset);
    const body = {
      items: [item({ id: `item-${offset}` })],
      total: 3,
      offset,
      ...(offset < 2 ? { nextOffset: offset + 1 } : {}),
    };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const params = { assistantId: "a", query: { view: "open" } };
  const signal = new AbortController().signal;
  const first = await assistantItemPages.read(params, signal, undefined);
  assert.equal(first.length, 1);
  asked.length = 0;
  const again = await assistantItemPages.read(params, signal, [
    first[0],
    { items: [], total: 3, offset: 1, nextOffset: 2 },
  ]);
  assert.deepEqual(asked, [0, 1]);
  assert.equal(again.length, 2);
});
