import "./fixtures/native-test-homes.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { profileRuntimeEnvironment } from "../dist/harness/profiles.js";
import { sessionEnvironment } from "../dist/session/session-ambient.js";
import { setLoginShellPathReaderForTests } from "../dist/session/login-path.js";
import { servicePath } from "../dist/platform/path-list.js";

const ambientKeys = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];

function withAmbientCredentials(run) {
  const previous = {};
  for (const key of ambientKeys) {
    previous[key] = process.env[key];
    process.env[key] = `ambient-${key}`;
  }
  try {
    return run();
  } finally {
    for (const key of ambientKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("a keyless server codex profile never inherits the daemon's credentials", (t) => {
  // Without a login shell PATH (session-path.test.mjs covers it) the session
  // PATH is the tools folder, then the inherited one.
  setLoginShellPathReaderForTests(() => undefined);
  t.after(() => setLoginShellPathReaderForTests(undefined));
  withAmbientCredentials(() => {
    const env = sessionEnvironment("/workspace", {
      id: "gw",
      runtime: "codex",
      label: "LLM Gateway",
      origin: "server",
      connectionType: "openai_compatible",
      baseUrl: "http://gateway.internal/v1",
    });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CODEX_API_KEY, undefined);
    // The endpoint and its non-credential configuration still go through.
    assert.equal(env.OPENAI_BASE_URL, "http://gateway.internal/v1");
    assert.equal(env.CODEX_BASE_URL, "http://gateway.internal/v1");
    // Inherited PATH is kept, repeats dropped; only Foundry's tools folder
    // goes in front.
    assert.ok(env.PATH.endsWith(`:${servicePath(process.env.PATH)}`));
  });
});

test("a keyless server claude profile never inherits the daemon's credentials", () => {
  withAmbientCredentials(() => {
    const env = sessionEnvironment("/workspace", {
      id: "gw",
      runtime: "claude",
      label: "Claude GW",
      origin: "server",
      connectionType: "anthropic_compatible",
      baseUrl: "http://gateway.internal",
    });
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_BASE_URL, "http://gateway.internal");
  });
});

test("a server profile with a dispatched key uses exactly that key", () => {
  withAmbientCredentials(() => {
    const env = sessionEnvironment("/workspace", {
      id: "gw",
      runtime: "codex",
      label: "LLM Gateway",
      origin: "server",
      connectionType: "openai_compatible",
      baseUrl: "http://gateway.internal/v1",
      apiKey: "dispatched-key",
    });
    assert.equal(env.OPENAI_API_KEY, "dispatched-key");
    assert.equal(env.CODEX_API_KEY, undefined);
  });
});

test("official local logins keep their existing native-login isolation", () => {
  withAmbientCredentials(() => {
    const env = sessionEnvironment("/workspace", {
      id: "codex_local",
      runtime: "codex",
      label: "Codex Local",
      connectionType: "local_login",
    });
    // Unchanged behaviour: the native login path pins the vendor endpoint and
    // blanks inherited key vars so the CLI uses the machine's own login.
    assert.equal(env.OPENAI_API_KEY, "");
    assert.equal(env.CODEX_API_KEY, "");
    assert.equal(env.CODEX_BASE_URL, "https://api.openai.com/v1");
  });
});

test("a device-owned compatible profile does not inherit unrelated credentials", () => {
  withAmbientCredentials(() => {
    const env = sessionEnvironment("/workspace", {
      id: "local_gw",
      runtime: "codex",
      label: "Local GW",
      origin: "device",
      connectionType: "openai_compatible",
      baseUrl: "http://gateway.internal/v1",
    });
    assert.equal(env.OPENAI_API_KEY, undefined);
  });
});

test("every Claude run may continue a session another account started", () => {
  for (const connectionType of [
    "local_login",
    "anthropic_compatible",
    "external",
  ])
    assert.equal(
      profileRuntimeEnvironment({
        id: "gw",
        runtime: "claude",
        label: "Claude",
        connectionType,
      }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG,
      "1",
      connectionType,
    );
});
