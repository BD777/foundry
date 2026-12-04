import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { setupDom } from "./harness/dom.mjs";

const { window, createRoot } = await setupDom();
const { DetectedProfilesPanel } =
  await import("../src/features/devices/detected-profiles-panel.tsx");

function profile(overrides) {
  return {
    id: "codex_local",
    deviceId: "dev_1",
    runtime: "codex",
    label: "Codex Local",
    status: "healthy",
    authMode: "local_config",
    secretStored: "local",
    configScope: "device",
    configLabel: "device local login",
    connectionType: "local_login",
    origin: "device",
    lastSeenLabel: "online",
    ...overrides,
  };
}

async function render(profiles) {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(DetectedProfilesPanel, {
        detectedProfiles: profiles,
        device: { id: "dev_1", label: "darwin-arm64" },
        onPromote: () => {},
        serverProfileCount: 0,
      }),
    );
  });
  return { host, root };
}

test("a signed-in local login names its account", async () => {
  const { host, root } = await render([
    profile({ accountLabel: "person@example.com" }),
  ]);

  assert.match(host.textContent, /Signed in as person@example\.com/);

  await act(async () => root.unmount());
});

test("a login with no account falls back to why it is unusable", async () => {
  const { host, root } = await render([
    profile({
      status: "missing_auth",
      authMode: "missing",
      statusDetail: "Codex is not signed in on this device.",
    }),
  ]);

  assert.match(host.textContent, /Codex is not signed in on this device\./);
  assert.doesNotMatch(host.textContent, /Signed in as/);

  await act(async () => root.unmount());
});
