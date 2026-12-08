import assert from "node:assert/strict";
import test from "node:test";
import { mockJsonFetch, setupDom } from "./harness/dom.mjs";

await setupDom();
const { lookUpSessionLinks, sessionLinkNamed } =
  await import("../src/features/chat/session/use-session-links.ts");

// DEV-395: a page refreshes every linked session's name each 15 s. It asks
// once for all of them, not once per session, and a session the person may
// not view is named nothing.
test("linked sessions are named by one batch read", async () => {
  const fetch = mockJsonFetch((method, url) => {
    if (method === "GET" && url.pathname === "/api/agent-sessions/links") {
      return {
        links: {
          sess_a: { id: "sess_a", workspaceId: "ws_1", title: "Alpha" },
          sess_b: { id: "sess_b", workspaceId: "ws_1", title: "Beta" },
        },
        missing: ["sess_hidden"],
      };
    }
    return undefined;
  });
  try {
    await Promise.all([
      lookUpSessionLinks(["sess_a", "sess_b", "sess_hidden"]),
      // A second reader of the same ids shares the read in flight.
      lookUpSessionLinks(["sess_a", "sess_b"]),
    ]);
    assert.equal(fetch.calls.length, 1);
    assert.deepEqual(fetch.calls[0].query.get("ids")?.split(","), [
      "sess_a",
      "sess_b",
      "sess_hidden",
    ]);
    assert.equal(sessionLinkNamed("sess_a")?.title, "Alpha");
    assert.equal(sessionLinkNamed("sess_b")?.title, "Beta");
    assert.equal(sessionLinkNamed("sess_hidden"), null);
  } finally {
    fetch.restore();
  }
});

test("a failed batch names nothing and is asked again", async () => {
  let failing = true;
  const fetch = mockJsonFetch((method, url) => {
    if (url.pathname !== "/api/agent-sessions/links") return undefined;
    if (failing)
      return new Response("{}", {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    return {
      links: {
        sess_retry: { id: "sess_retry", workspaceId: "ws_1", title: "Retried" },
      },
      missing: [],
    };
  });
  try {
    await lookUpSessionLinks(["sess_retry"]);
    assert.equal(sessionLinkNamed("sess_retry"), undefined);
    failing = false;
    await lookUpSessionLinks(["sess_retry"]);
    assert.equal(sessionLinkNamed("sess_retry")?.title, "Retried");
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});
