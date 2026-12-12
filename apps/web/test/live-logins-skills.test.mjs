import test from "node:test";
import assert from "node:assert/strict";
import {
  cloudflareSignInLogin,
  externalAccountLogin,
} from "../src/live/resources/account-logins.ts";
import {
  connectorPackagePanel,
  skillRepositories,
} from "../src/live/resources/skills.ts";

const login = (extra = {}) => ({
  id: "login_1",
  provider: "feishu",
  status: "pending",
  ...extra,
});
const future = (ms) => new Date(Date.now() + ms).toISOString();

test("a sign-in's first reading is the answer that started it, without a request", async () => {
  const seed = login({ intervalSeconds: 5 });
  for (const resource of [cloudflareSignInLogin, externalAccountLogin])
    assert.deepEqual(
      await resource.read({ id: seed.id, seed }, new AbortController().signal),
      { login: seed },
    );
});

test("a sign-in polls at the login's interval, never under two seconds, while pending", () => {
  for (const resource of [cloudflareSignInLogin, externalAccountLogin]) {
    const { pollMs, pollWhenHidden } = resource.fallback;
    assert.equal(pollWhenHidden, true, "the person authorizes in another tab");
    assert.equal(pollMs({ login: login({ intervalSeconds: 5 }) }), 5_000);
    assert.equal(pollMs({ login: login({ intervalSeconds: 1 }) }), 2_000);
    assert.equal(pollMs({ login: login({ status: "complete" }) }), undefined);
    assert.equal(pollMs({ login: login({ status: "failed" }) }), undefined);
    assert.equal(pollMs(undefined), undefined);
  }
});

test("a Cloudflare sign-in stops polling after a failed read; a QR sign-in after it expired", () => {
  assert.equal(
    cloudflareSignInLogin.fallback.pollMs({
      login: login(),
      error: new Error("offline"),
    }),
    undefined,
  );
  assert.equal(
    externalAccountLogin.fallback.pollMs({
      login: login({ expiresAt: future(60_000) }),
    }),
    2_000,
  );
  assert.equal(
    externalAccountLogin.fallback.pollMs({
      login: login({ expiresAt: future(-1_000) }),
    }),
    undefined,
  );
});

test("a QR sign-in read after it expired is not made", async () => {
  const expired = { login: login({ expiresAt: future(-1_000) }) };
  assert.equal(
    await externalAccountLogin.read(
      { id: "login_1", seed: expired.login },
      new AbortController().signal,
      expired,
    ),
    expired,
  );
});

test("repositories are read again only while a rollout moves", () => {
  const { pollMs } = skillRepositories.fallback;
  assert.equal(pollMs(undefined), undefined);
  assert.equal(pollMs([{ rollout: undefined }]), undefined);
  assert.equal(pollMs([{ rollout: { state: "canary", devices: [] } }]), 3_000);
  assert.equal(
    pollMs([
      { rollout: { state: "rolling", devices: [{ state: "waiting" }] } },
    ]),
    undefined,
    "one that only waits for offline devices needs no polling",
  );
});

test("a package panel follows the devices while one applies", () => {
  const { pollMs } = connectorPackagePanel.fallback;
  assert.equal(pollMs(undefined), undefined);
  assert.equal(pollMs({}), undefined);
  assert.equal(pollMs({ view: { devices: [{ state: "ready" }] } }), undefined);
  assert.equal(
    pollMs({
      view: { devices: [{ state: "ready" }, { state: "installing" }] },
    }),
    3_000,
  );
  assert.equal(pollMs({ view: { devices: [{ state: "pending" }] } }), 3_000);
});
