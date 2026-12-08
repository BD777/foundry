import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot: createReactRoot } = await setupDom();
const { ToastProvider } = await import("../src/components/ui/toast.tsx");
const mountedRoots = new Set();
afterEach(async () => {
  await act(async () => {
    for (const root of [...mountedRoots]) root.unmount();
  });
  document.body.replaceChildren();
});
function createRoot(container) {
  const root = createReactRoot(container);
  const wrapped = {
    render: (node) => root.render(createElement(ToastProvider, null, node)),
    unmount: () => {
      if (!mountedRoots.has(wrapped)) return;
      document
        .querySelectorAll(".fdy-toast-close")
        .forEach((button) => button.click());
      root.unmount();
      mountedRoots.delete(wrapped);
    },
  };
  mountedRoots.add(wrapped);
  return wrapped;
}
const { ProfilesFeature } = await import("../src/features/profiles/index.ts");
const profile = {
  authMode: "custom",
  baseUrl: "https://relay.test/v1",
  connectionType: "openai_compatible",
  hasCredential: true,
  id: "p1",
  label: "Relay",
  model: "gpt-5",
  runtime: "codex",
  updatedAtLabel: "2026-09-16T10:00:00Z",
};
const connectedDevice = {
  id: "d1",
  label: "Studio",
  status: "connected",
  lastSeenLabel: "just now",
};

const realFetch = globalThis.fetch;

const updatedBy = { userId: "user_1", name: "Orchestrator" };
const flashSummary = {
  id: "flash-1017",
  owner: "deepseek",
  displayName: "DeepSeek Flash 1017",
  aliasCount: 2,
  summary: "Fast and cheap for small, well-specified slices.",
  revision: 2,
  updatedAt: "2026-11-10T10:00:00Z",
  updatedBy,
};
const flashDetail = {
  guide: {
    id: "flash-1017",
    owner: "deepseek",
    displayName: "DeepSeek Flash 1017",
    aliases: [
      { providerId: "p1", runtime: "codex", model: "gpt-5" },
      { model: "deepseek/flash" },
    ],
    sections: {
      summary: "Fast and cheap for small, well-specified slices.",
      pitfalls: "- Drops **required** evidence when the brief is long",
    },
    revision: 2,
    updatedAt: "2026-11-10T10:00:00Z",
    updatedBy,
  },
  facts: {
    providers: [
      {
        alias: { model: "gpt-5" },
        contextWindow: 128000,
        workerGroupLabel: "Flash",
        tokensPerMinute: 6000000,
      },
    ],
    usage: {
      windowDays: 30,
      workerSessions: 12,
      requests: 340,
      avgRequestMs: 2400,
      tokPerSec: 58.3,
    },
  },
  observations: {
    total: 1,
    offset: 0,
    observations: [
      {
        id: "obs_1",
        guideId: "flash-1017",
        body: "Skipped the tests twice.",
        sessionIds: ["sess_42"],
        createdAt: "2026-11-09T10:00:00Z",
      },
    ],
  },
  revisions: [
    {
      revision: 2,
      changeSummary: "add pitfalls",
      updatedAt: "2026-11-10T10:00:00Z",
      updatedBy,
    },
    {
      revision: 1,
      changeSummary: "first draft",
      updatedAt: "2026-11-08T10:00:00Z",
      updatedBy,
    },
  ],
};
let guidesOverride;
let resolveOverride;
afterEach(() => {
  guidesOverride = undefined;
  resolveOverride = undefined;
});

/** The server's answers: a saved provider echoes its input. */
function serveProfiles({ path, body, method }) {
  if (path.endsWith("/models")) return Response.json([{ id: "gpt-5.6" }]);
  if (path === "/api/execution-default")
    return Response.json({
      saved: {
        providerId: "p1",
        runtime: "codex",
        model: "gpt-5",
        effort: "high",
        scope: "global",
      },
      effective: {
        providerId: "p1",
        runtime: "codex",
        model: "gpt-5",
        effort: "high",
        scope: "global",
      },
    });
  if (path === "/api/worker-groups") return Response.json([]);
  if (path === "/api/model-guides")
    return Response.json({
      guides: guidesOverride ?? [flashSummary],
      taskTypes: ["review"],
    });
  if (path === "/api/model-guides/resolve") {
    const resolution = resolveOverride ?? {
      guide: flashSummary,
      suggestedId: "flash-1017",
      suggestedIdTaken: true,
    };
    return Response.json(
      method === "POST"
        ? { resolutions: body.targets.map(() => resolution) }
        : resolution,
    );
  }
  if (path === "/api/model-guides/flash-1017")
    return Response.json(flashDetail);
  if (path === "/api/model-guides/flash-1017/revisions/1")
    return Response.json({
      guideId: "flash-1017",
      revision: 1,
      changeSummary: "first draft",
      snapshot: { ...flashDetail.guide, revision: 1 },
    });
  if (path.startsWith("/api/profiles") && body)
    return Response.json({
      ...profile,
      ...body,
      id: body.id ?? "created-profile",
    });
  return Response.json(profile);
}

test("the model guides list opens a guide's details", async () => {
  const view = await renderFeature({ tab: "guides" });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const headings = [...view.container.querySelectorAll("h2,h3")].map(
    (heading) => heading.textContent,
  );
  assert.ok(headings.includes("Model guides"));
  assert.ok(
    !headings.includes("Execution models"),
    "the guides section is its own page",
  );
  assert.equal(
    view.container.querySelector('[aria-label="Runtime"]'),
    null,
    "the runtime and device filters do not apply to guides",
  );
  assert.equal(view.container.querySelector('[aria-label^="Device"]'), null);
  const row = window.document.querySelector(
    'button[aria-label="Open guide DeepSeek Flash 1017"]',
  );
  assert.ok(row);
  assert.match(row.textContent, /flash-1017/);
  assert.match(row.textContent, /2 aliases/);
  assert.match(row.closest("li").textContent, /Fast and cheap/);
  assert.match(row.textContent, /Orchestrator/);
  await act(async () => {
    row.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const dialog = window.document.querySelector(".fdy-dialog");
  assert.ok(dialog);
  const text = dialog.textContent;
  assert.match(text, /Known pitfalls/);
  assert.match(text, /required/);
  assert.match(text, /deepseek\/flash/);
  assert.match(text, /128,000 tokens/);
  assert.match(text, /58\.3 tok\/s/);
  assert.match(text, /2\.4 s/);
  assert.match(text, /Skipped the tests twice/);
  assert.match(text, /Edit guide/);
  assert.ok(dialog.querySelector("details:not([open])"));
  assert.ok(dialog.querySelector('a[href*="sess_42"]'));
  assert.equal(
    dialog.querySelectorAll("textarea, input[type=text]").length,
    0,
    "the initial guide view has no editor",
  );
});

test("without guides the section says how they come to exist", async () => {
  guidesOverride = [];
  const view = await renderFeature({ tab: "guides" });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.match(
    view.container.textContent,
    /No guides yet\. Your orchestrator creates one the first time it hands work to a model/,
  );
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

test("the guides section lists the models in use that no guide covers, with a suggested id and an example sentence", async () => {
  resolveOverride = { suggestedId: "gpt-5", suggestedIdTaken: false };
  const view = await renderFeature({ tab: "guides" });
  await settle();
  const notice = view.query("[data-unlinked-models]");
  assert.ok(notice, "the configured model has no guide");
  assert.match(notice.textContent, /Models without a guide/);
  assert.match(notice.textContent, /gpt-5/);
  assert.match(notice.textContent, /Suggested id: gpt-5/);
  assert.match(notice.textContent, /Relay/);
  assert.ok(notice.querySelector('button[aria-label="Copy the example"]'));
  assert.ok(
    view.requests.some(
      (request) =>
        request.method === "POST" &&
        request.path === "/api/model-guides/resolve" &&
        request.body.targets.some((target) => target.model === "gpt-5"),
    ),
  );
  await unmount(view.root);

  resolveOverride = undefined;
  const covered = await renderFeature({ tab: "guides" });
  await settle();
  assert.equal(
    covered.query("[data-unlinked-models]"),
    null,
    "nothing is shown when every model has a guide",
  );
  await unmount(covered.root);
});

test("endpoint models link to their guide in small type; models without one show nothing", async () => {
  const relay = { ...profile, model: "gpt-5", models: ["gpt-5", "gpt-5-mini"] };
  const view = await renderFeature({ tab: "endpoints", profiles: [relay] });
  await settle();
  const tags = view.query("[data-model-guide-tags]");
  assert.ok(tags);
  assert.ok(
    tags.querySelector('button[aria-label^="Open the guide DeepSeek Flash"]'),
  );
  await unmount(view.root);
  resolveOverride = { suggestedId: "gpt-5", suggestedIdTaken: false };
  const none = await renderFeature({ tab: "endpoints", profiles: [relay] });
  await settle();
  assert.equal(none.query("[data-model-guide-tags]"), null);
  await unmount(none.root);
});

async function renderFeature(overrides = {}, serve = serveProfiles) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const events = [];
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = {
      method: init.method ?? "GET",
      path: new URL(String(input)).pathname,
      query: new URL(String(input)).searchParams,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    return serve(request);
  };
  const onEvent = async (event) => {
    events.push(event);
  };
  await act(async () => {
    root.render(
      createElement(ProfilesFeature, {
        busy: false,
        devices: [connectedDevice],
        onEvent,
        profiles: [profile],
        tab: "endpoints",
        onTabChange: (tab) => events.push({ type: "tab", tab }),
        ...overrides,
      }),
    );
  });

  const query = (selector) => window.document.querySelector(selector);
  const buttonWithText = (text) =>
    [...window.document.querySelectorAll(".fdy-profile-card")].find((button) =>
      button.textContent.includes(text),
    ) ??
    [...window.document.querySelectorAll("button")].find((button) =>
      button.textContent.includes(text),
    );
  const clickButton = async (text) => {
    const button = buttonWithText(text);
    assert.ok(button, `missing button containing ${text}`);
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  const type = async (selector, value) => {
    const input = query(selector);
    assert.ok(input, `missing input for ${selector}`);
    const setter = Object.getOwnPropertyDescriptor(
      input instanceof window.HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype,
      "value",
    ).set;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };

  return {
    buttonWithText,
    clickButton,
    container,
    events,
    query,
    requests,
    root,
    type,
  };
}

async function unmount(root) {
  await act(async () => root.unmount());
  window.document.body.replaceChildren();
  globalThis.fetch = realFetch;
}

const operationalRequests = (view) =>
  view.requests.filter(
    (request) =>
      !(
        (request.method === "GET" &&
          (request.path === "/api/execution-default" ||
            request.path === "/api/worker-groups" ||
            request.path.startsWith("/api/model-guides"))) ||
        (request.method === "POST" &&
          request.path === "/api/model-guides/resolve")
      ),
  );
const sent = (view) =>
  operationalRequests(view).map(
    (request) => `${request.method} ${request.path}`,
  );

test("profiles are flat cards and editing uses a modal with write-only credentials", async () => {
  const view = await renderFeature();

  assert.equal(view.query(".fdy-profile-card-grid") !== null, true);
  assert.equal(view.query(".fdy-profile-editor"), null);
  await view.clickButton("Relay");

  assert.equal(view.query('[role="dialog"]') !== null, true);
  const keyInput = view.query('input[aria-label="Profile API key"]');
  assert.equal(keyInput.type, "password");
  assert.equal(keyInput.value, "");
  assert.match(keyInput.placeholder, /leave blank to keep it/);

  await view.type('input[aria-label="Profile API key"]', "sk-rotated");
  await view.clickButton("Save provider");
  assert.deepEqual(sent(view), ["PUT /api/profiles/p1"]);
  assert.equal(operationalRequests(view)[0].body.apiKey, "sk-rotated");
  assert.deepEqual(view.events, [
    { type: "profiles.changed" },
    { type: "notice.requested", message: "Relay saved." },
  ]);
  assert.equal(view.query('input[aria-label="Profile API key"]').value, "");
  assert.ok(!view.container.textContent.includes("sk-rotated"));

  await unmount(view.root);
});

test("clearing a sealed credential takes a deliberate second click", async () => {
  const view = await renderFeature();
  await view.clickButton("Relay");

  await view.clickButton("Clear credential");
  assert.deepEqual(operationalRequests(view), []);
  assert.ok(view.buttonWithText("Clear it for good?"));

  await view.clickButton("Clear it for good?");
  assert.deepEqual(sent(view), ["POST /api/profiles/p1/credential/clear"]);

  await unmount(view.root);
});

test("deleting a profile also needs the second click", async () => {
  const view = await renderFeature();
  await view.clickButton("Relay");

  await view.clickButton("Delete");
  assert.deepEqual(operationalRequests(view), []);

  await view.clickButton("Delete this provider?");
  assert.deepEqual(sent(view), ["DELETE /api/profiles/p1"]);

  await unmount(view.root);
});

test("new connections only offer API endpoints, never a global official account", async () => {
  const view = await renderFeature({ profiles: [] });

  assert.match(view.container.textContent, /Add your first model provider/);
  assert.equal(view.query('[role="dialog"]'), null);
  await view.clickButton("New provider");

  assert.equal(view.query('[role="dialog"]') !== null, true);
  assert.ok(view.query('input[aria-label="Profile base URL"]'));
  assert.equal(
    view.query('[aria-label="Profile authentication"]') !== null,
    false,
  );
  assert.equal(view.buttonWithText("Save and connect account"), undefined);

  await unmount(view.root);
});

test("legacy official profiles are retained as data but absent from global connections", async () => {
  const view = await renderFeature({
    profiles: [
      profile,
      {
        ...profile,
        id: "official",
        label: "Codex Provider",
        authMode: "official",
        connectionType: "local_login",
      },
    ],
  });
  assert.doesNotMatch(view.container.textContent, /Codex Provider/);
  // Subscriptions are their own group on the page, not server providers.
  assert.match(view.container.textContent, /Subscriptions/);
  await unmount(view.root);
});

test("a refused catalog reports inside the model picker and leaves the form usable", async () => {
  const view = await renderFeature({}, (request) =>
    request.path.endsWith("/models")
      ? Response.json(
          { error: "relay.test answered 401. Type the model instead." },
          { status: 502 },
        )
      : serveProfiles(request),
  );
  await view.clickButton("Relay");

  await act(async () => {
    view.query(".fdy-model-combobox-trigger").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => {
    view
      .query('[aria-label="Refresh models from the endpoint"]')
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  // The endpoint's answer belongs next to the field that asked for it, and a
  // refused catalog must not take the page's error line or block saving.
  assert.match(window.document.body.textContent, /answered 401/);
  assert.equal(view.query('.fdy-alert[data-tone="error"]'), null);
  assert.equal(view.buttonWithText("Save provider").disabled, false);

  await unmount(view.root);
});

/**
 * The list used to badge credential placement ("Key sealed", "Device login"),
 * which said nothing about whether a profile could run and contradicted the
 * Device page. It now reports usability from the shared resolver.
 */
test("an unassigned connection is configured, not an authentication failure", async () => {
  const view = await renderFeature({
    deviceProfiles: [],
    providerHealth: [{ provider: "codex", status: "healthy" }],
  });

  const card = view.query(".fdy-profile-card");
  assert.match(card.textContent, /Configured · Not assigned/);
  // The old vocabulary described where the key lived, not whether it worked.
  assert.doesNotMatch(card.textContent, /Key sealed|Device login/);

  await unmount(view.root);
});

test("global connection usage counts devices without inheriting their health", async () => {
  const view = await renderFeature({
    deviceProfiles: [{ deviceId: "d1", enabled: true, profileId: "p1" }],
    providerHealth: [{ provider: "codex", status: "healthy" }],
  });

  const card = view.query(".fdy-profile-card");
  assert.match(card.textContent, /Configured · 1 device/);
  // With nothing to fix, the row is free to describe the model it runs.
  assert.match(card.textContent, /gpt-5/);

  await unmount(view.root);
});

test("a keyless connection is described neutrally, never as a warning", async () => {
  const view = await renderFeature({
    deviceProfiles: [{ deviceId: "d1", enabled: true, profileId: "p1" }],
    profiles: [{ ...profile, hasCredential: false }],
    providerHealth: [{ provider: "codex", status: "healthy" }],
  });

  const card = view.query(".fdy-profile-card");
  assert.match(card.textContent, /No key configured · 1 device/);
  // A keyless gateway is a valid configuration: the warn badge must not appear.
  assert.equal(card.querySelector(".fdy-badge-warn"), null);

  await unmount(view.root);
});

test("each model's context window shows where it comes from and saves the person's own", async () => {
  const relay = {
    ...profile,
    model: "auto_model/alwaysday1_max",
    models: ["auto_model/alwaysday1_max", "gpt-5.5", "ark/60b-0614c"],
    contextWindows: { "ark/60b-0614c": 150_000 },
  };
  const view = await renderFeature({ profiles: [relay] }, (request) =>
    request.path.endsWith("/models")
      ? Response.json([
          { id: "auto_model/alwaysday1_max", contextWindow: 1_000_000 },
          { id: "ark/60b-0614c", contextWindow: 200_000 },
        ])
      : serveProfiles(request),
  );
  await view.clickButton("Relay");
  const section = [...window.document.querySelectorAll("details")].find(
    (details) =>
      details.querySelector("summary").textContent === "Context windows",
  );
  assert.ok(section, "missing the context windows section");
  // Opening the section reads the endpoint's windows from the server's copy.
  await act(async () => {
    section.open = true;
    section.dispatchEvent(new window.Event("toggle"));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const models = view.requests.filter((request) =>
    request.path.endsWith("/models"),
  );
  assert.equal(models.length, 1);
  assert.equal(models[0].body.refresh, undefined);
  const rows = Object.fromEntries(
    [...section.querySelectorAll(".fdy-context-window-row")].map((row) => [
      row.querySelector("label").textContent,
      [
        window.document.getElementById(
          row.querySelector("input").getAttribute("aria-describedby"),
        ).textContent,
        row.querySelector("input").value,
      ],
    ]),
  );
  assert.deepEqual(rows, {
    "auto_model/alwaysday1_max": ["Automatic: 1M · endpoint model list", ""],
    "gpt-5.5": ["Automatic: 272K · official model", ""],
    "ark/60b-0614c": ["Automatic: 200K · endpoint model list", "150K"],
  });

  // A typed window that is not one blocks saving until it is fixed.
  const input = '[aria-label="Context window for gpt-5.5"]';
  await view.type(input, "lots");
  assert.ok(view.query(".fdy-context-window-error"));
  assert.equal(view.buttonWithText("Save provider").disabled, true);
  await view.type(input, "400k");
  assert.equal(view.query(".fdy-context-window-error"), null);
  await view.clickButton("Save provider");
  const saved = view.requests.find((request) => request.method === "PUT");
  assert.deepEqual(saved.body.contextWindows, {
    "gpt-5.5": 400_000,
    "ark/60b-0614c": 150_000,
  });

  await unmount(view.root);
});

test("each model can set custom input, cache and output prices", async () => {
  const relay = { ...profile, models: ["gpt-5"] };
  const view = await renderFeature({ profiles: [relay] });
  await view.clickButton("Relay");
  const section = [...window.document.querySelectorAll("details")].find(
    (details) =>
      details.querySelector("summary").textContent === "Custom model prices",
  );
  assert.ok(section, "missing the custom model prices section");
  await act(async () => {
    section.open = true;
    section.dispatchEvent(new window.Event("toggle"));
  });

  await view.type(
    '[aria-label="Input price for gpt-5 per one million tokens"]',
    "2.5",
  );
  assert.match(section.textContent, /Enter all four prices/);
  assert.equal(view.buttonWithText("Save provider").disabled, true);

  await view.type(
    '[aria-label="Cache-read price for gpt-5 per one million tokens"]',
    "0.25",
  );
  await view.type(
    '[aria-label="Cache-write price for gpt-5 per one million tokens"]',
    "3.125",
  );
  await view.type(
    '[aria-label="Output price for gpt-5 per one million tokens"]',
    "10",
  );
  assert.doesNotMatch(section.textContent, /Enter all four prices/);
  assert.equal(view.buttonWithText("Save provider").disabled, false);

  await view.clickButton("Save provider");
  const saved = view.requests.find((request) => request.method === "PUT");
  assert.deepEqual(saved.body.modelPrices, {
    "gpt-5": {
      inputPerMillion: 2.5,
      cacheReadPerMillion: 0.25,
      cacheWritePerMillion: 3.125,
      outputPerMillion: 10,
    },
  });

  await unmount(view.root);
});

test("a compatible Codex endpoint shows its learned transport and saves an override", async () => {
  const relay = {
    ...profile,
    codexTransport: "auto",
    codexTransportLearned: {
      transport: "https",
      detail: "unexpected status 404 Not Found",
      learnedAt: "2026-10-14T08:00:00Z",
    },
  };
  const view = await renderFeature({ profiles: [relay] });
  const card = view.query(".fdy-profile-card").textContent;
  assert.match(card, /Transport: HTTPS · learned Oct 14, 2026/);
  await view.clickButton("Relay");
  const status = view.query('.fdy-profile-editor [role="status"]').textContent;
  assert.equal(
    status,
    "Transport: HTTPS (learned Oct 14, 2026: Codex fell back to HTTPS: unexpected status 404 Not Found)",
  );
  const group = view.query('[aria-label="Codex Responses transport"]');
  const websocket = [...group.querySelectorAll("button")].find(
    (button) => button.textContent === "WebSocket",
  );
  await act(async () => websocket.click());
  assert.equal(
    view.query('.fdy-profile-editor [role="status"]').textContent,
    "Transport: WebSocket (set here)",
  );
  await view.clickButton("Save provider");
  const saved = view.requests.find((request) => request.method === "PUT");
  assert.equal(saved.body.codexTransport, "websocket");
  await unmount(view.root);
});

test("a Claude endpoint has no Codex transport", async () => {
  const claude = {
    ...profile,
    runtime: "claude",
    connectionType: "anthropic_compatible",
  };
  const view = await renderFeature({ profiles: [claude] });
  await view.clickButton("Relay");
  assert.equal(view.query('[aria-label="Codex Responses transport"]'), null);
  await view.clickButton("Save provider");
  const saved = view.requests.find((request) => request.method === "PUT");
  assert.equal(saved.body.codexTransport, undefined);
  await unmount(view.root);
});

test("Model providers is a flat section menu in two groups, and the filters belong to the model source sections only", async () => {
  const view = await renderFeature({ tab: "subscriptions" });
  try {
    const nav = window.document.querySelector("[data-provider-nav]");
    assert.deepEqual(
      [...nav.querySelectorAll("section")].map((group) => [
        group.querySelector("h2").textContent,
        [...group.querySelectorAll("a")].map((item) => item.textContent),
      ]),
      [
        ["Execution", ["Model guides"]],
        [
          "Model sources",
          ["Subscriptions", "API endpoints", "Launch environments"],
        ],
      ],
    );
    const items = [...nav.querySelectorAll("a")];
    assert.deepEqual(
      items.map((item) => item.textContent),
      ["Model guides", "Subscriptions", "API endpoints", "Launch environments"],
    );
    assert.deepEqual(
      items.map((item) => item.getAttribute("href")),
      ["guides", "subscriptions", "endpoints", "environments"].map(
        (section) => `/model-providers/${section}`,
      ),
    );
    assert.equal(items[1].getAttribute("aria-current"), "page");
    assert.ok(view.query('[aria-label="Runtime"]'));
    assert.ok(view.query('[aria-label^="Device"]'));
    // The page-wide default execution model may name Relay; its endpoint
    // card belongs to the API endpoints section only.
    assert.ok(
      ![...window.document.querySelectorAll(".fdy-profile-card")].some((card) =>
        card.textContent.includes("Relay"),
      ),
    );
    await act(async () => {
      items[2].dispatchEvent(
        new window.MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    assert.deepEqual(view.events.at(-1), { type: "tab", tab: "endpoints" });
  } finally {
    await unmount(view.root);
  }
  for (const tab of ["guides"]) {
    const other = await renderFeature({ tab });
    try {
      assert.equal(other.query('[aria-label="Runtime"]'), null, tab);
      assert.equal(other.query('[aria-label^="Device"]'), null, tab);
      assert.equal(other.query(".fdy-profile-card"), null, tab);
    } finally {
      await unmount(other.root);
    }
  }
  for (const tab of ["endpoints", "environments"]) {
    const filtered = await renderFeature({ tab });
    try {
      assert.ok(filtered.query('[aria-label="Runtime"]'), tab);
      assert.ok(filtered.query('[aria-label^="Device"]'), tab);
    } finally {
      await unmount(filtered.root);
    }
  }
});

test("a connector's launch environment has the same defaults as a login", async () => {
  const limen = {
    id: "limen_default",
    deviceId: "d1",
    runtime: "claude",
    label: "Limen · default",
    connectionType: "external",
    origin: "device",
    configScope: "device",
    configLabel: "Limen connector",
    status: "healthy",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    externalConnection: { executable: "/x", args: [], identity: "a" },
    connector: { kind: "limen", label: "Limen" },
  };
  const view = await renderFeature(
    {
      tab: "environments",
      agentProfiles: [limen],
      devices: [{ ...connectedDevice, owned: true }],
    },
    ({ path, body }) =>
      path.endsWith("/models")
        ? Response.json(limen.models.map((id) => ({ id })))
        : Response.json({ ...limen, ...body }),
  );
  try {
    const toggle = window.document.querySelector(
      '[aria-label="Defaults for Limen · default on Studio"]',
    );
    assert.ok(toggle, "missing the Defaults toggle");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    await act(async () => {
      toggle.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const catalog = view.requests.find((r) => r.path.endsWith("/models"));
    assert.equal(catalog.body.profile.connectionType, "external");
    assert.equal(catalog.body.profile.id, "limen_default");
    assert.match(
      view.container.textContent,
      /Models Limen · default offers on this device/,
    );
    await view.clickButton("Save defaults");
    const saved = view.requests.find(
      (r) => r.method === "POST" && r.path === "/api/agent-profiles",
    );
    assert.equal(saved.body.connectionType, "external");
    assert.equal(saved.body.deviceId, "d1");
    assert.equal(saved.body.model, "claude-sonnet-4-5");
  } finally {
    await unmount(view.root);
  }
});

test("a launch environment whose quota is used up is a warning, its defaults still editable", async () => {
  const message =
    "Claude Code returned an error result: You've hit your weekly limit · resets 2pm (America/Toronto)";
  const limen = {
    id: "limen_default",
    deviceId: "d1",
    runtime: "claude",
    label: "Limen · default",
    connectionType: "external",
    origin: "device",
    configScope: "device",
    configLabel: "Limen connector",
    status: "unavailable",
    statusDetail: message,
    check: {
      status: "failed",
      checkedAt: "2026-11-06T02:00:00Z",
      message,
      reason: "quota_exhausted",
    },
    model: "claude-opus-4-1",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    externalConnection: { executable: "/x", args: [], identity: "a" },
    connector: { kind: "limen", label: "Limen" },
  };
  const view = await renderFeature(
    {
      tab: "environments",
      agentProfiles: [limen],
      devices: [{ ...connectedDevice, owned: true }],
    },
    ({ path, body }) =>
      path.endsWith("/models")
        ? Response.json(limen.models.map((id) => ({ id })))
        : Response.json({ ...limen, ...body }),
  );
  try {
    const text = view.container.textContent;
    assert.match(
      text,
      /Limen's quota is used up · resets 2pm \(America\/Toronto\)/,
    );
    assert.match(text, /Quota used up/);
    assert.doesNotMatch(text, /Last check failed|Check failed|did not answer/);
    assert.ok(view.buttonWithText("Check again"), "Check stays the retry");
    const toggle = window.document.querySelector(
      '[aria-label="Defaults for Limen · default on Studio"]',
    );
    assert.ok(toggle, "defaults stay reachable");
    await act(async () => {
      toggle.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(view.buttonWithText("Save defaults"));
  } finally {
    await unmount(view.root);
  }
});

test("a provider is verified on an assigned device only after a second click that names the quota", async () => {
  const checkedAt = "2026-11-09T02:00:00Z";
  let checked = false;
  const view = await renderFeature(
    {
      deviceProfiles: [{ deviceId: "d1", enabled: true, profileId: "p1" }],
      agentProfiles: [],
    },
    (request) => {
      if (request.path === "/api/profiles/p1/check") {
        checked = true;
        return Response.json({ status: "passed", checkedAt });
      }
      return serveProfiles(request);
    },
  );
  try {
    await view.clickButton("Relay");
    assert.match(
      window.document.body.textContent,
      /Not verified on this device/,
    );
    await view.clickButton("Verify");
    assert.equal(checked, false, "the first click only explains the cost");
    assert.ok(view.buttonWithText("Run one short conversation? Uses quota"));
    await view.clickButton("Run one short conversation? Uses quota");
    const sentCheck = view.requests.find(
      (r) => r.path === "/api/profiles/p1/check",
    );
    assert.equal(sentCheck.method, "POST");
    assert.deepEqual(sentCheck.body, { deviceId: "d1" });
    assert.ok(
      view.events.some((event) => event.type === "profiles.changed"),
      "the page reads the stored result",
    );
  } finally {
    await unmount(view.root);
  }
});

test("a provider's check result shows per device and on its card; offline devices say why they cannot verify", async () => {
  const serverRow = (deviceId, check) => ({
    id: "p1",
    deviceId,
    origin: "server",
    runtime: "codex",
    label: "Relay",
    connectionType: "openai_compatible",
    configScope: "device",
    configLabel: "Server",
    status: "healthy",
    check,
  });
  const view = await renderFeature({
    devices: [
      connectedDevice,
      { id: "d2", label: "Laptop", status: "offline", lastSeenLabel: "1h" },
    ],
    deviceProfiles: [
      { deviceId: "d1", enabled: true, profileId: "p1" },
      { deviceId: "d2", enabled: true, profileId: "p1" },
    ],
    agentProfiles: [
      serverRow("d1", {
        status: "failed",
        checkedAt: "2026-11-09T02:00:00Z",
        message: "401 invalid key",
      }),
      serverRow("d2", { status: "passed", checkedAt: "2026-11-09T01:00:00Z" }),
    ],
  });
  try {
    assert.match(
      view.query(".fdy-profile-card").textContent,
      /Check failed on 1 device/,
    );
    await view.clickButton("Relay");
    const text = window.document.body.textContent;
    assert.match(text, /Check failed: 401 invalid key/);
    assert.match(text, /Verified · .* · Connect the device to verify/);
    const again = [...window.document.querySelectorAll("button")].filter(
      (button) => button.textContent === "Verify again",
    );
    assert.equal(again.length, 2);
    assert.equal(again[0].disabled, false);
    assert.equal(again[1].disabled, true, "an offline device cannot verify");
  } finally {
    await unmount(view.root);
  }
});

test("a refused check is reported inline on its device", async () => {
  const view = await renderFeature(
    {
      deviceProfiles: [{ deviceId: "d1", enabled: true, profileId: "p1" }],
    },
    (request) =>
      request.path === "/api/profiles/p1/check"
        ? Response.json(
            { error: "Studio's worker is too old; update its worker." },
            { status: 409 },
          )
        : serveProfiles(request),
  );
  try {
    await view.clickButton("Relay");
    await view.clickButton("Verify");
    await view.clickButton("Run one short conversation? Uses quota");
    const alert = view.query('[role="alert"]');
    assert.ok(alert, "missing the inline error");
    assert.match(
      alert.textContent,
      /Could not verify: Studio's worker is too old; update its worker\./,
    );
    assert.ok(view.buttonWithText("Verify"), "Verify stays the retry");
  } finally {
    await unmount(view.root);
  }
});

/** One group whose members run on two accounts, with the server's live domain state. */
test("guide task previews and stale edits preserve the draft and require the newest revision", async () => {
  const view = await renderFeature({ tab: "guides" }, (request) => {
    if (
      request.path === "/api/model-guides" &&
      request.query.get("taskType") === "review"
    )
      return Response.json({
        guides: [{ ...flashSummary, taskBullets: ["Inspect the diff first."] }],
        taskTypes: ["review"],
      });
    if (request.path.endsWith("/flash-1017") && request.method === "PUT") {
      if (request.body.expectedRevision === 2)
        return Response.json(
          {
            code: "revision_conflict",
            guide: {
              ...flashDetail.guide,
              revision: 3,
              sections: { summary: "Other editor's summary" },
            },
          },
          { status: 409 },
        );
      return Response.json({
        guide: {
          ...flashDetail.guide,
          revision: 4,
          sections: request.body.sections,
        },
        saved: true,
      });
    }
    return serveProfiles(request);
  });
  try {
    await settle();
    const filter = view.query('button[aria-label^="Task type"]');
    assert.ok(filter);
    await act(async () => {
      filter.dispatchEvent(
        new window.PointerEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      filter.click();
    });
    await settle();
    const review = [
      ...document.querySelectorAll('[role="menuitemradio"], [role="option"]'),
    ].find((row) => row.textContent.includes("review"));
    assert.ok(review, "derived task label can be selected");
    await act(async () => {
      review.click();
    });
    await settle();
    const guide = view
      .query('button[aria-label="Open guide DeepSeek Flash 1017"]')
      .closest("li");
    assert.match(guide.textContent, /Fast and cheap.*Inspect the diff first/);
    await view.clickButton("DeepSeek Flash 1017");
    await view.clickButton("Edit guide");
    await view.type("textarea", "My draft");
    await view.type(
      ".fdy-dialog input:not([required]):not([maxlength])",
      " UI  Verification ",
    );
    await view.clickButton("Use label");
    await view.type(
      '.fdy-dialog input[maxlength="200"]',
      "Check at 390 pixels.",
    );
    await view.type(".fdy-dialog input[required]", "Tighten summary");
    await view.clickButton("Save");
    assert.match(view.query(".fdy-dialog").textContent, /now at revision 3/);
    assert.match(
      view.query(".fdy-dialog").textContent,
      /Other editor's summary/,
    );
    assert.equal(view.query("textarea").value, "My draft");
    await view.clickButton("Use this revision with my draft");
    await view.clickButton("Save");
    const writes = view.requests.filter((request) => request.method === "PUT");
    assert.deepEqual(
      writes.map((request) => request.body.expectedRevision),
      [2, 3],
    );
    assert.deepEqual(writes[1].body.sections, { summary: "My draft" });
    assert.deepEqual(writes[1].body.taskNotes, {
      "ui-verification": ["Check at 390 pixels."],
    });
  } finally {
    await unmount(view.root);
  }
});

test("provider limits retain saved model overrides and leave price unset when blank", async () => {
  const view = await renderFeature({ tab: "endpoints" }, (request) =>
    request.path === "/api/model-providers/p1/facts"
      ? Response.json({
          settings: request.body ?? {
            models: { "gpt-5": { limits: { qpm: 20 } } },
          },
        })
      : serveProfiles(request),
  );
  try {
    await view.clickButton("Limits and pricing");
    assert.ok(
      view.query(
        '.fdy-dialog input[placeholder="e.g. gpt-5.4-mini"].fdy-field-boxed',
      ),
    );
    assert.match(
      view.query(".fdy-dialog").textContent,
      /may exceed the monthly budget/,
    );
    await view.type('.fdy-dialog input[type="number"]', "120");
    await view.clickButton("Save");
    const write = view.requests.find((request) => request.method === "PUT");
    assert.deepEqual(write.body, {
      limits: { qpm: 120 },
      models: { "gpt-5": { limits: { qpm: 20 } } },
    });
  } finally {
    await unmount(view.root);
  }
});

test("missing device and profile messages are localized without hiding other failures", async () => {
  const { i18n } = await import("../src/i18n/index.ts");
  const { accountErrorMessage } =
    await import("../src/features/profiles/account-error-message.ts");
  const previous = i18n.language;
  try {
    await i18n.changeLanguage("zh-CN");
    assert.match(
      accountErrorMessage("device not found"),
      /已离线或已移除.*重试/,
    );
    assert.match(
      accountErrorMessage("profile not found"),
      /模型账号已不可用.*刷新模型目录/,
    );
    assert.equal(accountErrorMessage("rate limited"), "rate limited");
  } finally {
    await i18n.changeLanguage(previous);
  }
});
