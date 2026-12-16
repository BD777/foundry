import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { installScopedDom } from "./harness/dom.mjs";
import { toast as sonner } from "sonner";
import { toastGone, toastShown } from "./toast-wait.mjs";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A page whose fetch is `routes` and whose downloads are recorded, not saved. */
async function setup(t, routes) {
  const calls = [];
  const saved = [];
  const dom = await installScopedDom(t, {
    fetch: async (input, init = {}) => {
      const url = new URL(String(input), "https://foundry.example");
      const method = (init.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      const route = routes(method, url, init);
      return route instanceof Promise ? route : route;
    },
  });
  dom.window.HTMLAnchorElement.prototype.click = function () {
    saved.push({ download: this.download, href: this.href });
  };
  // Sonner's store outlives a page: start without the last test's toasts.
  sonner.dismiss();
  t.after(() => sonner.dismiss());
  const { ToastProvider } = await import("../src/components/ui/toast.tsx");
  await dom.mount(createElement(ToastProvider, null), { radix: true });
  const downloads =
    await import("../src/features/chat/context/chat-tree-downloads.ts");
  return { ...dom, calls, saved, downloads };
}

const toastText = () =>
  [...document.querySelectorAll(".fdy-toast")].map((node) => node.textContent);
const abortable = (init) =>
  new Promise((_, reject) =>
    init.signal?.addEventListener("abort", () => reject(init.signal.reason), {
      once: true,
    }),
  );

const link = (name, size = 5) => ({
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  name,
  size,
  url: `/api/downloads/tok-${name}`,
});
const base = "/api/workspace-files/archives";
const running = (extra = {}) => ({
  archiveId: "ar1",
  bytes: 1024,
  files: 3,
  name: "_work.zip",
  state: "running",
  totalBytes: 4096,
  totalFiles: 12,
  ...extra,
});

test("one file is minted a link and handed to the browser's download manager", async (t) => {
  const { act, calls, saved, downloads } = await setup(t, (method, url) =>
    method === "POST" &&
    url.pathname === "/api/agent-sessions/s1/files/download-link"
      ? json(link("a.txt"))
      : json({}, 404),
  );
  downloads.downloadSessionFile({ path: "/w/docs/a.txt", sessionId: "s1" });
  await toastShown(act, '.fdy-toast[data-tone="success"]');
  // Only the mint is a page request: the bytes never pass through the page.
  assert.deepEqual(calls, ["POST /api/agent-sessions/s1/files/download-link"]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].download, "a.txt");
  assert.match(saved[0].href, /\/api\/downloads\/tok-a\.txt$/);
  assert.match(toastText().join("|"), /Downloading a\.txt/);
});

test("a workspace file is minted a link by its workspace path", async (t) => {
  const { act, calls, saved, downloads } = await setup(t, (method, url) =>
    method === "POST" &&
    url.pathname === "/api/workspace-files/download-link" &&
    url.searchParams.get("workspaceId") === "w1" &&
    url.searchParams.get("path") === "第十届/资料.md"
      ? json(link("资料.md"))
      : json({}, 404),
  );
  downloads.downloadWorkspaceFile({
    path: "第十届/资料.md",
    workspaceId: "w1",
  });
  await toastShown(act, '.fdy-toast[data-tone="success"]');
  assert.deepEqual(calls, ["POST /api/workspace-files/download-link"]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].download, "资料.md");
});

test("a folder is zipped on the device with counts, then handed over as a link and kept for the download", async (t) => {
  let polls = 0;
  const { act, calls, saved, downloads } = await setup(t, (method, url) => {
    if (method === "POST" && url.pathname === base) {
      assert.equal(url.searchParams.get("workspaceId"), "ws1");
      assert.equal(url.searchParams.get("path"), "recon/_work");
      return json(running({ files: 0, bytes: 0 }));
    }
    if (method === "GET" && url.pathname === `${base}/ar1`) {
      polls += 1;
      return json(
        running({
          archiveBytes: 3,
          files: 12,
          bytes: 4096,
          state: polls < 2 ? "running" : "ready",
        }),
      );
    }
    if (method === "POST" && url.pathname === `${base}/ar1/download-link`)
      return json(link("_work.zip", 3));
    return json({}, 404);
  });
  downloads.downloadWorkspaceFolder({
    path: "recon/_work",
    workspaceId: "ws1",
  });
  await toastShown(act, ".fdy-toast");
  assert.match(toastText().join("|"), /Zipping _work/);
  await toastShown(act, '.fdy-toast[data-tone="success"]');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].download, "_work.zip");
  assert.match(saved[0].href, /\/api\/downloads\/tok-_work\.zip$/);
  // No DELETE: the device keeps the zip for the browser, then expires it.
  assert.deepEqual(calls, [
    "POST /api/workspace-files/archives",
    "GET /api/workspace-files/archives/ar1",
    "GET /api/workspace-files/archives/ar1",
    "POST /api/workspace-files/archives/ar1/download-link",
  ]);
});

test("the zipping toast shows files and bytes of the total", async (t) => {
  const { act, downloads } = await setup(t, (method, url, init) => {
    if (method === "POST" && url.pathname === base) return json(running());
    if (method === "GET") return json(running({ files: 5, bytes: 2048 }));
    return abortable(init);
  });
  downloads.downloadWorkspaceFolder({ path: "w", workspaceId: "ws1" });
  await toastShown(act, ".fdy-toast");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  assert.match(toastText().join("|"), /3 of 12 files · 1 KB of 4 KB/);
  // Stop the polling this test started.
  await act(async () =>
    [...document.querySelectorAll(".fdy-toast button")]
      .find((button) => button.textContent === "Cancel")
      .click(),
  );
});

for (const [name, reply, expected] of [
  [
    "over the size limit",
    { code: "too_large", error: "exceeds" },
    /larger than 2\.0 GB/,
  ],
  [
    "over the file limit",
    { code: "too_many_files", error: "many" },
    /more than 20,000 files/,
  ],
  [
    "short of disk space",
    { code: "no_space", error: "disk" },
    /free disk space/,
  ],
]) {
  test(`a folder ${name} says so and saves nothing`, async (t) => {
    const { act, saved, downloads } = await setup(t, (method) =>
      method === "POST"
        ? json(running({ state: "failed", ...reply }))
        : new Response(null, { status: 204 }),
    );
    downloads.downloadWorkspaceFolder({ path: "big", workspaceId: "ws1" });
    await toastShown(act, '.fdy-toast[data-tone="error"]');
    const text = toastText().join("|");
    assert.match(text, /Could not download big\.zip/);
    assert.match(text, expected);
    assert.match(text, /Retry/);
    assert.equal(saved.length, 0);
  });
}

test("a link refused as too large reads as the limit", async (t) => {
  const { act, downloads } = await setup(t, () =>
    json({ code: "file_too_large", error: "too big" }, 413),
  );
  downloads.downloadSessionFile({ path: "/w/big.bin", sessionId: "s1" });
  await toastShown(act, '.fdy-toast[data-tone="error"]');
  assert.match(toastText().join("|"), /larger than 2\.0 GB/);
});

const holding = () => (method, url, init) => {
  if (method === "POST" && url.pathname === base) return json(running());
  if (method === "GET") return json(running({ files: 5 }));
  if (method === "DELETE" && url.pathname === `${base}/ar3`)
    return new Response(null, { status: 204 });
  return abortable(init);
};

test("Cancel stops the zip on the device and saves nothing", async (t) => {
  const { act, calls, saved, downloads } = await setup(
    t,
    (method, url, init) =>
      method === "POST"
        ? json(running({ archiveId: "ar3" }))
        : holding()(method, url, init),
  );
  downloads.downloadWorkspaceFolder({ path: "w", workspaceId: "ws1" });
  await toastShown(act, ".fdy-toast");
  const cancel = [...document.querySelectorAll(".fdy-toast button")].find(
    (button) => button.textContent === "Cancel",
  );
  await act(async () => cancel.click());
  await toastGone(act, ".fdy-toast");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.ok(
    calls.includes("DELETE /api/workspace-files/archives/ar3"),
    calls.join("|"),
  );
  assert.equal(saved.length, 0);
});

test("the toast's close button cancels a running zip too, removing its file", async (t) => {
  const { act, calls, saved, downloads } = await setup(
    t,
    (method, url, init) =>
      method === "POST"
        ? json(running({ archiveId: "ar3" }))
        : holding()(method, url, init),
  );
  downloads.downloadWorkspaceFolder({ path: "w", workspaceId: "ws1" });
  await toastShown(act, ".fdy-toast");
  await act(async () => document.querySelector(".fdy-toast-close").click());
  await toastGone(act, ".fdy-toast");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.ok(
    calls.includes("DELETE /api/workspace-files/archives/ar3"),
    calls.join("|"),
  );
  assert.equal(saved.length, 0);
});
