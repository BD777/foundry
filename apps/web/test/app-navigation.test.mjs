import assert from "node:assert/strict";
import test from "node:test";
import {
  isAppPath,
  parseAppRoute,
  pathForAppRoute,
} from "../src/lib/routes.ts";
import {
  assistantEntryRoute,
  resolveAssistantSelection,
} from "../src/app/use-assistant-route-resolution.ts";
import { navSections, simpleNavSections } from "../src/app/navigation.ts";
import {
  viewErrorLabel,
  viewErrorResetKey,
} from "../src/app/view-error-policy.ts";
import {
  errorBoundaryMessage,
  requiresPageReload,
  shouldResetErrorBoundary,
} from "../src/lib/error-boundary-policy.ts";

test("module load failures require a page reload, ordinary render errors do not", () => {
  for (const message of [
    "Failed to fetch dynamically imported module: http://127.0.0.1:31983/node_modules/.vite/deps/highlighted-body-old.js?v=old",
    "error loading dynamically imported module: https://example.test/chunk.js",
    "Importing a module script failed.",
    "Loading chunk 42 failed.",
  ]) {
    assert.equal(requiresPageReload(message), true);
  }
  for (const message of [
    "Failed to fetch",
    "Cannot read properties of undefined",
    "",
  ]) {
    assert.equal(requiresPageReload(message), false);
  }
});

const routes = [
  { view: "assistants" },
  { view: "assistant" },
  { view: "assistant", assistantId: "asst_work" },
  { view: "assistantSettings" },
  { view: "assistantSettings", assistantId: "asst_work" },
  { view: "assistantSettings", assistantSection: "rules" },
  {
    view: "assistantSettings",
    assistantId: "asst/work",
    assistantSection: "places",
  },
  { view: "issues" },
  { view: "issue", selectedIssueId: "iss_42" },
  { view: "chats" },
  { view: "chats", chatView: "archived" },
  { view: "chats", selectedChatId: "chat_7" },
  { view: "assets" },
  { view: "skills" },
  { view: "foundrySkill" },
  { view: "settings" },
  { view: "channels" },
  { view: "sharing" },
  { view: "workspaceConnectors" },
  { view: "workspace" },
  { view: "locations" },
  { view: "devices" },
  {
    view: "devices",
    selectedDeviceId: "dev/other machine",
    deviceSection: "agents",
  },
  { view: "locations", selectedDeviceId: "dev2" },
  { view: "devices", selectedDeviceId: "dev2", deviceSection: "resources" },
  { view: "profiles", providerTab: "guides" },
  { view: "profiles", providerTab: "subscriptions" },
  { view: "profiles", providerTab: "endpoints" },
  { view: "profiles", providerTab: "environments" },
  { view: "connectors", connectorTab: "feishu" },
  { view: "usage" },
  { view: "resources" },
];

test("workspace sections have canonical URLs while legacy links still resolve", () => {
  // Model providers was "Server connections" at /connections (and /profiles).
  // The bare page, unknown sections, and retired model settings open subscriptions.
  for (const path of [
    "/model-providers",
    "/model-providers/default",
    "/model-providers/groups",
    "/model-providers/nope",
    "/connections",
    "/profiles",
  ])
    assert.deepEqual(parseAppRoute(path), {
      view: "profiles",
      providerTab: "subscriptions",
    });
  for (const section of [
    "guides",
    "subscriptions",
    "endpoints",
    "environments",
  ]) {
    assert.deepEqual(parseAppRoute(`/model-providers/${section}`), {
      view: "profiles",
      providerTab: section,
    });
    assert.equal(
      pathForAppRoute({ view: "profiles", providerTab: section }),
      `/model-providers/${section}`,
    );
  }
  assert.equal(
    pathForAppRoute({ view: "profiles" }),
    "/model-providers/subscriptions",
  );
  // Connectors has one tab per connector in its path; the bare page and the
  // old External accounts page open the first tab. Which kinds exist is the
  // catalog's (extensions add some), so any plain name is kept and a kind
  // the catalog lacks opens its first tab on the page.
  for (const path of [
    "/connectors",
    "/connectors/feishu",
    "/external-accounts",
  ])
    assert.deepEqual(parseAppRoute(path), {
      view: "connectors",
      connectorTab: "feishu",
    });
  assert.deepEqual(parseAppRoute("/connectors/my-tool"), {
    view: "connectors",
    connectorTab: "my-tool",
  });
  assert.deepEqual(parseAppRoute("/connectors/Bad%20Name"), {
    view: "connectors",
    connectorTab: "feishu",
  });
  assert.equal(pathForAppRoute({ view: "connectors" }), "/connectors/feishu");
  for (const section of ["settings", "assets", "skills", "channels"]) {
    assert.deepEqual(parseAppRoute(`/${section}`), { view: section });
    assert.deepEqual(parseAppRoute(`/workspace/${section}`), { view: section });
    assert.equal(pathForAppRoute({ view: section }), `/workspace/${section}`);
  }
  // Channels was the "Feishu Bot" tab at /feishu and /workspace/feishu.
  for (const path of ["/feishu", "/workspace/feishu"])
    assert.deepEqual(parseAppRoute(path), { view: "channels" });
  // The workspace's Connectors tab was "Accounts" at /workspace/accounts.
  for (const path of ["/workspace/connectors", "/workspace/accounts"])
    assert.deepEqual(parseAppRoute(path), { view: "workspaceConnectors" });
  assert.equal(
    pathForAppRoute({ view: "workspaceConnectors" }),
    "/workspace/connectors",
  );
  assert.deepEqual(parseAppRoute("/workspace/sharing"), { view: "sharing" });
  assert.equal(pathForAppRoute({ view: "sharing" }), "/workspace/sharing");
  // The foundry skill's page sits under the Skills page it opens from.
  assert.deepEqual(parseAppRoute("/workspace/skills/foundry"), {
    view: "foundrySkill",
  });
  assert.equal(
    pathForAppRoute({ view: "foundrySkill" }),
    "/workspace/skills/foundry",
  );
});

test("global management routes and error boundaries do not inherit a workspace", () => {
  assert.deepEqual(parseAppRoute("/devices/dev2"), {
    view: "devices",
    selectedDeviceId: "dev2",
    deviceSection: "agents",
  });
  // A device's workspaces moved to the Workspaces page; old links land there.
  assert.deepEqual(parseAppRoute("/devices/dev2/workspaces"), {
    view: "locations",
    selectedDeviceId: "dev2",
  });
  const route = {
    view: "devices",
    selectedDeviceId: "dev2",
    workspaceId: "ws1",
  };
  assert.equal(
    viewErrorResetKey(route),
    viewErrorResetKey({ ...route, workspaceId: "ws-other" }),
  );
  assert.notEqual(
    viewErrorResetKey(route),
    viewErrorResetKey({ ...route, selectedDeviceId: "dev3" }),
  );
  // The resource inventory spans every device; its filters are query
  // parameters, not path segments.
  assert.deepEqual(parseAppRoute("/resources"), { view: "resources" });
  assert.equal(pathForAppRoute({ view: "resources" }), "/resources");
  assert.deepEqual(parseAppRoute("/usage"), { view: "usage" });
  assert.equal(pathForAppRoute({ view: "usage" }), "/usage");
  assert.equal(
    viewErrorResetKey({ view: "usage", workspaceId: "ws1" }),
    viewErrorResetKey({ view: "usage", workspaceId: "ws2" }),
  );
  assert.equal(
    viewErrorResetKey({ view: "resources", workspaceId: "ws1" }),
    viewErrorResetKey({ view: "resources", workspaceId: "ws2" }),
  );
});

// parseAppRoute may return an explicit `selectedChatId: undefined`, which is
// behaviourally the same route as omitting the key.
function normalizeRoute(route) {
  return Object.fromEntries(
    Object.entries(route).filter(([, value]) => value !== undefined),
  );
}

test("every route round trips through its path", () => {
  for (const route of routes) {
    assert.deepEqual(
      normalizeRoute(parseAppRoute(pathForAppRoute(route))),
      route,
      `round trip failed for ${JSON.stringify(route)}`,
    );
  }
});

test("round trips selection ids that need percent encoding", () => {
  const chatRoute = { view: "chats", selectedChatId: "chat/a b?c#d" };
  const chatPath = pathForAppRoute(chatRoute);

  assert.equal(chatPath, "/chats/chat%2Fa%20b%3Fc%23d");
  assert.deepEqual(normalizeRoute(parseAppRoute(chatPath)), chatRoute);

  const issueRoute = { view: "issue", selectedIssueId: "iss #9/ä" };
  assert.deepEqual(
    normalizeRoute(parseAppRoute(pathForAppRoute(issueRoute))),
    issueRoute,
  );
});

test("issue route without an id degrades to the issues list", () => {
  assert.equal(pathForAppRoute({ view: "issue" }), "/issues");
  assert.deepEqual(parseAppRoute("/issues"), { view: "issues" });
});

test("opening Foundry lands on the assistant; unknown paths open the workspace overview", () => {
  for (const path of ["", "/"]) {
    assert.deepEqual(parseAppRoute(path), { view: "assistant" });
  }
  for (const path of ["/nope", "/unknown/deep/path"]) {
    assert.deepEqual(parseAppRoute(path), { view: "workspace" });
  }
});

test("assistant routes name their object while legacy addresses wait for the remembered choice", () => {
  assert.deepEqual(parseAppRoute("/assistants"), { view: "assistants" });
  assert.equal(pathForAppRoute({ view: "assistants" }), "/assistants");
  assert.deepEqual(parseAppRoute("/assistants/asst%2Fwork"), {
    view: "assistant",
    assistantId: "asst/work",
  });
  assert.deepEqual(parseAppRoute("/assistants/asst_work/settings/places"), {
    view: "assistantSettings",
    assistantId: "asst_work",
    assistantSection: "places",
  });
});

const assistantRows = [
  { id: "asst_default", isDefault: true },
  { id: "asst_work", isDefault: false },
];

test("the assistant entry opens the valid remembered conversation", () => {
  assert.deepEqual(assistantEntryRoute(assistantRows, "asst_work"), {
    view: "assistant",
    assistantId: "asst_work",
  });
  for (const path of ["/", "/assistant", "/assistant/settings/rules"]) {
    const selection = resolveAssistantSelection(
      path,
      assistantRows,
      "asst_work",
    );
    assert.equal(selection.assistantId, "asst_work");
    assert.equal(selection.stale, false);
    assert.deepEqual(
      selection.destination,
      path === "/"
        ? { view: "assistant", assistantId: "asst_work" }
        : path === "/assistant"
          ? { view: "assistant", assistantId: "asst_work" }
          : {
              view: "assistantSettings",
              assistantId: "asst_work",
              assistantSection: "rules",
            },
    );
  }
});

test("without a remembered choice the assistant entry opens the list", () => {
  assert.deepEqual(assistantEntryRoute(assistantRows, ""), {
    view: "assistants",
  });
  const legacy = resolveAssistantSelection("/", assistantRows, "");
  assert.deepEqual(legacy, {
    destination: { view: "assistants" },
    stale: false,
    clearSelection: true,
  });
  const single = resolveAssistantSelection(
    "/assistant",
    [{ id: "asst_only", isDefault: true }],
    "",
  );
  assert.deepEqual(single.destination, { view: "assistants" });
});

test("a deleted assistant clears the stale choice and opens the list", () => {
  const selection = resolveAssistantSelection(
    "/assistants/asst_deleted/settings/places",
    assistantRows,
    "asst_deleted",
  );
  assert.deepEqual(selection, {
    destination: { view: "assistants" },
    stale: true,
    clearSelection: true,
  });

  const fromList = resolveAssistantSelection(
    "/assistants",
    assistantRows,
    "asst_deleted",
    "asst_deleted",
  );
  assert.deepEqual(fromList, {
    stale: true,
    clearSelection: true,
  });
});

test("the items page lives at /items; the old /assistant/items links still open it", () => {
  for (const prefix of ["/items", "/assistant/items"]) {
    assert.deepEqual(parseAppRoute(prefix), { view: "items" });
    assert.deepEqual(parseAppRoute(`${prefix}/item_1`), {
      view: "items",
      selectedItemId: "item_1",
    });
  }
  assert.equal(pathForAppRoute({ view: "items" }), "/items");
  assert.equal(
    pathForAppRoute({ view: "items", selectedItemId: "item/1" }),
    "/items/item%2F1",
  );
  assert.equal(isAppPath("/items/item_1"), true);
});

test("a direct load or reload of the items page opens the default assistant, not the list", () => {
  // A fresh browser has no remembered choice: the default stands in, unremembered.
  assert.deepEqual(resolveAssistantSelection("/items", assistantRows, ""), {
    assistantId: "asst_default",
    fallback: true,
    stale: false,
    clearSelection: false,
  });
  // A second run, with the default already selected, still remembers nothing.
  assert.deepEqual(
    resolveAssistantSelection("/items", assistantRows, "", "asst_default"),
    {
      assistantId: "asst_default",
      fallback: true,
      stale: false,
      clearSelection: false,
    },
  );
  // A remembered choice wins over the default and needs no fallback.
  assert.deepEqual(
    resolveAssistantSelection("/items/item_1", assistantRows, "asst_work"),
    { assistantId: "asst_work", stale: false, clearSelection: false },
  );
  // A deleted remembered choice is stale; the default stands in for this load.
  assert.deepEqual(
    resolveAssistantSelection("/items", assistantRows, "asst_deleted"),
    {
      assistantId: "asst_default",
      fallback: true,
      stale: true,
      clearSelection: false,
    },
  );
  // With no default flagged, the items page still needs no redirect.
  assert.deepEqual(
    resolveAssistantSelection(
      "/items",
      [{ id: "asst_a", isDefault: false }],
      "",
    ),
    { stale: false, clearSelection: false },
  );
  // The legacy assistant home keeps asking for the remembered choice.
  assert.deepEqual(
    resolveAssistantSelection("/assistant", assistantRows, "").destination,
    {
      view: "assistants",
    },
  );
});

test("Needs you, items and the assistant are the person's own section, first, in both interfaces, once, with no settings entry", () => {
  for (const sections of [navSections, simpleNavSections]) {
    assert.equal(sections[0].id, "yours");
    assert.deepEqual(
      sections[0].items.map((item) => item.id),
      ["pending", "items", "assistant"],
    );
    assert.equal(
      sections.some((section) => section.id === "assistant"),
      false,
    );
    assert.equal(
      sections.some((section) =>
        section.items.some((item) => item.id === "assistantSettings"),
      ),
      false,
    );
    for (const id of ["pending", "items", "assistant"]) {
      const entries = sections.flatMap((section) =>
        section.items.filter((item) => item.id === id),
      );
      assert.equal(entries.length, 1);
    }
  }
});

test("the assistant's settings sections have their own URLs", () => {
  assert.equal(
    pathForAppRoute({ view: "assistantSettings" }),
    "/assistant/settings",
  );
  assert.deepEqual(parseAppRoute("/assistant/settings"), {
    view: "assistantSettings",
  });
  assert.deepEqual(parseAppRoute("/assistant/settings/nope"), {
    view: "assistantSettings",
  });
  assert.deepEqual(parseAppRoute("/assistant/settings/status"), {
    view: "assistantSettings",
    assistantSection: "status",
  });
  assert.equal(
    pathForAppRoute({
      view: "assistantSettings",
      assistantSection: "status",
    }),
    "/assistant/settings/status",
  );
  assert.equal(
    viewErrorResetKey({ view: "assistant", workspaceId: "ws1" }),
    viewErrorResetKey({ view: "assistant", workspaceId: "ws2" }),
  );
});

test("tolerates trailing slashes and malformed percent escapes", () => {
  assert.deepEqual(parseAppRoute("/chats/"), {
    view: "chats",
    selectedChatId: undefined,
  });
  assert.deepEqual(parseAppRoute("/chats/chat%ZZ"), {
    view: "chats",
    selectedChatId: "chat%ZZ",
  });
});

test("extra path segments do not change the resolved view", () => {
  assert.deepEqual(normalizeRoute(parseAppRoute("/runs/extra")), {
    view: "issues",
  });
  assert.deepEqual(parseAppRoute("/issues/iss_1/timeline"), {
    view: "issue",
    selectedIssueId: "iss_1",
  });
});

test("view reset key tracks only the scope a view renders from", () => {
  const base = {
    selectedChatId: "chat_1",
    selectedIssueId: "iss_1",
    view: "chats",
    workspaceId: "ws_1",
  };

  assert.equal(
    viewErrorResetKey(base),
    viewErrorResetKey({ ...base, selectedIssueId: "iss_2" }),
    "chat view must ignore issue selection",
  );
  assert.notEqual(
    viewErrorResetKey(base),
    viewErrorResetKey({ ...base, selectedChatId: "chat_2" }),
  );
  assert.notEqual(
    viewErrorResetKey(base),
    viewErrorResetKey({ ...base, workspaceId: "ws_2" }),
  );

  const issueView = { ...base, view: "issue" };
  assert.notEqual(
    viewErrorResetKey(issueView),
    viewErrorResetKey({ ...issueView, selectedIssueId: "iss_2" }),
  );
  assert.equal(
    viewErrorResetKey(issueView),
    viewErrorResetKey({ ...issueView, selectedChatId: "chat_2" }),
  );

  const runsView = { ...base, view: "runs" };
  assert.equal(
    viewErrorResetKey(runsView),
    viewErrorResetKey({
      ...runsView,
      selectedChatId: "chat_9",
      selectedIssueId: "iss_9",
    }),
  );
});

test("every navigable view has boundary copy", () => {
  for (const route of routes) {
    assert.ok(viewErrorLabel(route.view), `missing label for ${route.view}`);
  }
});

test("boundary resets only for a failed scope that changed", () => {
  assert.equal(
    shouldResetErrorBoundary({
      failed: true,
      nextResetKey: "ws_1|runs|",
      previousResetKey: "ws_1|issues|",
    }),
    true,
  );
  assert.equal(
    shouldResetErrorBoundary({
      failed: true,
      nextResetKey: "ws_1|runs|",
      previousResetKey: "ws_1|runs|",
    }),
    false,
    "a stable scope must not clear the fallback on every re-render",
  );
  assert.equal(
    shouldResetErrorBoundary({
      failed: false,
      nextResetKey: "ws_1|runs|",
      previousResetKey: "ws_1|issues|",
    }),
    false,
  );
});

test("boundary message prefers the error text and never renders empty", () => {
  assert.equal(
    errorBoundaryMessage(new Error("cannot read runs")),
    "cannot read runs",
  );
  assert.equal(
    errorBoundaryMessage(new Error("   ")),
    "The view stopped responding.",
  );
  assert.equal(errorBoundaryMessage("boom"), "The view stopped responding.");
  assert.equal(errorBoundaryMessage(undefined), "The view stopped responding.");
});

test("legacy item conversation URLs normalize to the canonical item route", () => {
  const route = { view: "items", selectedItemId: "item one" };
  for (const url of [
    "/items/item%20one",
    "/items/item%20one/conversation",
    "/assistant/items/item%20one",
  ]) {
    assert.deepEqual(parseAppRoute(url), route);
    assert.equal(pathForAppRoute(parseAppRoute(url)), "/items/item%20one");
  }
});
