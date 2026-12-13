import test from "node:test";
import assert from "node:assert/strict";
import { defineLiveResource } from "../src/live/define.ts";
import { createLiveStore } from "../src/live/live-store.ts";

/** A fake stream, clock and page visibility for one store. */
function harness(tuning = {}, { streamOpen } = {}) {
  const handlers = new Map();
  const lifecycles = new Set();
  const visibilityListeners = new Set();
  const timers = new Map();
  let nextTimer = 1;
  let now = 0;
  let visible = true;
  const environment = {
    stream: {
      onStreamEvent(type, handler) {
        const set = handlers.get(type) ?? new Set();
        handlers.set(type, set);
        set.add(handler);
        return () => set.delete(handler);
      },
      onStreamLifecycle(lifecycle) {
        lifecycles.add(lifecycle);
        return () => lifecycles.delete(lifecycle);
      },
    },
    now: () => now,
    setTimer(run, ms) {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    visibility: {
      visible: () => visible,
      onChange(listener) {
        visibilityListeners.add(listener);
        return () => visibilityListeners.delete(listener);
      },
    },
  };
  if (streamOpen !== undefined) environment.stream.isOpen = streamOpen;
  const store = createLiveStore(environment, {
    readDelayMs: 100,
    streamDownPollMs: 20_000,
    releaseMs: 30_000,
    ...tuning,
  });
  return {
    store,
    /** Lets answered reads land. */
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
    /** Runs timers due within `ms`, in order. */
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers]
          .filter(([, timer]) => timer.at <= until)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      now = until;
    },
    emit(type, payload) {
      for (const handler of [...(handlers.get(type) ?? [])]) handler(payload);
    },
    following: (type) => handlers.get(type)?.size ?? 0,
    streamError: () => lifecycles.forEach((l) => l.onError?.()),
    streamOpen: () => lifecycles.forEach((l) => l.onOpen?.()),
    resync: () => lifecycles.forEach((l) => l.onResync?.()),
    setVisible(next) {
      visible = next;
      visibilityListeners.forEach((listener) => listener());
    },
  };
}

/** A resource whose reads are recorded and answered by hand. */
function counter(options = {}) {
  const reads = [];
  const resource = defineLiveResource({
    name: `counter-${Math.random()}`,
    scope: "account",
    read: (params, signal) =>
      new Promise((resolve, reject) => {
        reads.push({ params, signal, resolve, reject });
      }),
    changedBy: {
      agent_session_completed: (session, params) =>
        session.workspaceId === params.workspaceId ? "read" : undefined,
      chats_changed: () => ({
        apply: (current, payload) => ({ ...current, title: payload.title }),
      }),
    },
    ...options,
  });
  return {
    resource,
    reads,
    answer: (value, index = reads.length - 1) => reads[index].resolve(value),
  };
}

const params = { workspaceId: "w1" };

test("a subscriber reads once; params with the same key share the entry", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const seen = [];
  h.store.subscribe(resource, params, () =>
    seen.push(h.store.snapshot(resource, params)),
  );
  h.store.subscribe(resource, { workspaceId: "w1" }, () => undefined);
  assert.equal(reads.length, 1);
  assert.equal(h.store.snapshot(resource, params).loading, true);
  answer({ n: 1 });
  await h.settle();
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
  assert.equal(h.store.snapshot(resource, params).loading, false);
  assert.equal(seen.length, 1);
});

test("announcements gather into one read; one in flight queues one follow-up", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();

  h.emit("agent_session_completed", { workspaceId: "w1" });
  h.emit("agent_session_completed", { workspaceId: "w1" });
  h.emit("agent_session_completed", { workspaceId: "other" });
  await h.advance(99);
  assert.equal(reads.length, 1, "debounced");
  await h.advance(1);
  assert.equal(reads.length, 2, "one read for the burst");

  // While that read is in flight, more announcements queue exactly one more.
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  assert.equal(reads.length, 2, "never two reads in flight");
  answer({ n: 2 });
  await h.settle();
  assert.equal(reads.length, 3, "one follow-up");
  answer({ n: 3 });
  await h.settle();
  await h.advance(1_000);
  assert.equal(reads.length, 3);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 3 });
});

test("a hidden tab reads nothing and reads once when shown", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.setVisible(false);
  h.emit("agent_session_completed", { workspaceId: "w1" });
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(5_000);
  assert.equal(reads.length, 1);
  h.setVisible(true);
  assert.equal(reads.length, 2);
  answer({ n: 2 });
  await h.settle();
  // Shown again with nothing announced: no read.
  h.setVisible(false);
  h.setVisible(true);
  assert.equal(reads.length, 2);
});

test("readWhenHidden reads announcements in a hidden tab", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({ readWhenHidden: true });
  h.setVisible(false);
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 1, "first read while hidden");
  answer({ n: 1 });
  await h.settle();
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  assert.equal(reads.length, 2);
});

test("a resync reads every subscribed entry again", async () => {
  const h = harness();
  const a = counter();
  const b = counter();
  h.store.subscribe(a.resource, params, () => undefined);
  h.store.subscribe(b.resource, params, () => undefined);
  a.answer({ n: 1 });
  b.answer({ n: 1 });
  await h.settle();
  h.resync();
  assert.equal(a.reads.length, 2);
  assert.equal(b.reads.length, 2);
});

test("while the stream is down it polls slowly; up again it stops", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 1, "no poll while the stream is up");

  h.streamError();
  await h.advance(19_999);
  assert.equal(reads.length, 1);
  await h.advance(1);
  assert.equal(reads.length, 2);
  answer({ n: 2 });
  await h.settle();
  await h.advance(20_000);
  assert.equal(reads.length, 3);
  answer({ n: 3 });
  await h.settle();

  // Hidden: no fallback reads.
  h.setVisible(false);
  await h.advance(60_000);
  assert.equal(reads.length, 3);
  h.setVisible(true);
  assert.equal(reads.length, 4, "overdue on show");
  answer({ n: 4 });
  await h.settle();

  h.streamOpen();
  await h.advance(120_000);
  assert.equal(reads.length, 4);
});

test("pollMs polls while subscribed, visible and while(data) holds", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    fallback: { pollMs: 3_000, while: (data) => data?.running === true },
  });
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ running: true });
  await h.settle();
  await h.advance(3_000);
  assert.equal(reads.length, 2);
  answer({ running: false });
  await h.settle();
  await h.advance(30_000);
  assert.equal(reads.length, 2, "stops once while fails");

  const other = counter({ fallback: { pollMs: 10_000 } });
  const leaveOther = h.store.subscribe(other.resource, params, () => undefined);
  other.answer({});
  await h.settle();
  h.setVisible(false);
  await h.advance(60_000);
  assert.equal(other.reads.length, 1, "paused while hidden");
  h.setVisible(true);
  assert.equal(other.reads.length, 2);
  other.answer({});
  await h.settle();
  leaveOther();
  await h.advance(60_000);
  assert.equal(other.reads.length, 2, "no poll without subscribers");
  leave();
});

test("an entry outlives its last subscriber for releaseMs, then is dropped", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  leave();
  // Back within releaseMs: the data is there, no new read.
  await h.advance(10_000);
  const back = h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 1);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
  back();
  // Announced while nobody subscribes: read on return.
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(1_000);
  assert.equal(reads.length, 1);
  const again = h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 2);
  answer({ n: 2 });
  await h.settle();
  again();
  await h.advance(30_000);
  assert.equal(h.following("agent_session_completed"), 0, "stream left");
  assert.equal(h.store.snapshot(resource, params).loading, true, "dropped");
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 3);
});

test("a dropped entry aborts its read", async () => {
  const h = harness();
  const { resource, reads } = counter();
  const leave = h.store.subscribe(resource, params, () => undefined);
  leave();
  await h.advance(30_000);
  assert.equal(reads[0].signal.aborted, true);
});

test("mutate writes an answer without a read; an older read in flight is read again", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.store.mutate(resource, params, (current) => ({ ...current, n: 5 }));
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 5 });
  assert.equal(reads.length, 1);

  h.resync();
  assert.equal(reads.length, 2);
  h.store.mutate(resource, params, () => ({ n: 6 }));
  answer({ n: 4 }); // started before the write
  await h.settle();
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 6 });
  assert.equal(reads.length, 3, "read again");
  answer({ n: 6 });
  await h.settle();
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 6 });
});

test("an event carrying data is applied without a read", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.emit("chats_changed", { title: "new" });
  await h.advance(1_000);
  assert.deepEqual(h.store.snapshot(resource, params).data, {
    n: 1,
    title: "new",
  });
  assert.equal(reads.length, 1);
});

test("a failed read keeps the data and reports the error", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.resync();
  reads[1].reject(new Error("offline"));
  await h.settle();
  const snapshot = h.store.snapshot(resource, params);
  assert.deepEqual(snapshot.data, { n: 1 });
  assert.equal(snapshot.error.message, "offline");
});

test("pollMs may follow the data, and pollWhenHidden keeps polling in a hidden tab", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    fallback: {
      pollMs: (data) => (data?.ready ? undefined : data?.slow ? 10_000 : 2_000),
      pollWhenHidden: true,
    },
  });
  h.store.subscribe(resource, params, () => undefined);
  answer({});
  await h.settle();
  await h.advance(2_000);
  assert.equal(reads.length, 2, "the fast interval while not ready");
  answer({ slow: true });
  await h.settle();
  h.setVisible(false);
  await h.advance(9_999);
  assert.equal(reads.length, 2);
  await h.advance(1);
  assert.equal(
    reads.length,
    3,
    "a hidden tab polls, at the interval for the data",
  );
  answer({ ready: true });
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 3, "undefined stops the poll");
});

test("refresh reads now, resolves with the answer, and a read passes the data held", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const seen = [];
  const inner = resource.read;
  resource.read = (p, signal, current) => {
    seen.push(current);
    return inner(p, signal, current);
  };
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  let refreshed = false;
  const done = h.store.refresh(resource, params).then(() => (refreshed = true));
  assert.equal(reads.length, 2, "no debounce");
  await h.settle();
  assert.equal(refreshed, false, "waits for the answer");
  answer({ n: 2 });
  await done;
  assert.deepEqual(seen, [undefined, { n: 1 }]);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 2 });
  // Nobody holds it: nothing to read.
  await h.store.refresh(resource, { workspaceId: "other" });
  assert.equal(reads.length, 2);
});

test("a subscriber's pollMs speeds up the shared entry for as long as it stays", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    fallback: { whileStreamDown: false },
  });
  h.store.subscribe(resource, params, () => undefined);
  answer({});
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 1, "the resource itself does not poll");
  const leave = h.store.subscribe(resource, params, () => undefined, {
    pollMs: 1_500,
  });
  assert.equal(reads.length, 2, "data older than the pace is read at once");
  answer({});
  await h.settle();
  await h.advance(1_500);
  assert.equal(reads.length, 3);
  answer({});
  await h.settle();
  leave();
  await h.advance(60_000);
  assert.equal(reads.length, 3, "back to the declared poll once it leaves");
});

test("readAtMostEveryMs reads now when the window passed, else once when it has", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    readDelayMs: 0,
    changedBy: {
      agent_session_completed: () => ({ readAtMostEveryMs: 4_000 }),
    },
  });
  h.store.subscribe(resource, params, () => undefined);
  answer({});
  await h.settle();
  await h.advance(4_000);
  h.emit("agent_session_completed", {});
  assert.equal(reads.length, 2, "the window passed: read now");
  answer({});
  await h.settle();
  h.emit("agent_session_completed", {});
  h.emit("agent_session_completed", {});
  assert.equal(reads.length, 2, "inside the window: wait");
  await h.advance(3_999);
  assert.equal(reads.length, 2);
  await h.advance(1);
  assert.equal(reads.length, 3, "one read when the window ends");
});

test("mutate answering undefined changes nothing", async () => {
  const h = harness();
  const { resource, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.store.mutate(resource, params, () => undefined);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
  const refreshed = h.store.refresh(resource, params);
  answer({ n: 2 });
  await refreshed;
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 2 });
});

test("a returning subscriber reads again a resource no event announces", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({ changedBy: undefined });
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  leave();
  await h.advance(10_000);
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 2);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
});

test("a read and an event handler see the data the entry holds", async () => {
  const h = harness();
  const currents = [];
  const reads = [];
  const resource = defineLiveResource({
    name: "holds",
    scope: "account",
    read: (_params, _signal, current) =>
      new Promise((resolve) => {
        currents.push(current);
        reads.push(resolve);
      }),
    changedBy: {
      agent_session_completed: (session, _params, current) =>
        current?.sessions.includes(session.id) ? "read" : undefined,
    },
  });
  h.store.subscribe(resource, undefined, () => undefined);
  reads[0]({ sessions: ["s1"] });
  await h.settle();
  assert.deepEqual(currents, [undefined]);

  h.emit("agent_session_completed", { id: "other" });
  await h.advance(1_000);
  assert.equal(reads.length, 1, "a session the data does not name");
  h.emit("agent_session_completed", { id: "s1" });
  await h.advance(100);
  assert.equal(reads.length, 2);
  assert.deepEqual(currents[1], { sessions: ["s1"] });
});

test("pollMs as a function picks the interval from the data and the failure", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    fallback: {
      pollMs: (data, error) =>
        error ? 30_000 : data?.following ? 25_000 : data ? 5_000 : undefined,
    },
  });
  h.store.subscribe(resource, params, () => undefined);
  answer({ following: false });
  await h.settle();
  await h.advance(5_000);
  assert.equal(reads.length, 2, "5 s while it cannot follow");
  answer({ following: true });
  await h.settle();
  await h.advance(24_999);
  assert.equal(reads.length, 2);
  await h.advance(1);
  assert.equal(reads.length, 3, "25 s while it follows");
  reads[2].reject(new Error("offline"));
  await h.settle();
  await h.advance(29_999);
  assert.equal(reads.length, 3);
  await h.advance(1);
  assert.equal(reads.length, 4, "30 s after a failure");
});

test("refresh reads at once and settles with the read's outcome", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();

  const done = [];
  const refreshed = h.store.refresh(resource, params).then(
    () => done.push("ok"),
    (error) => done.push(error.message),
  );
  assert.equal(reads.length, 2, "no debounce");
  answer({ n: 2 });
  await refreshed;
  assert.deepEqual(done, ["ok"]);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 2 });

  const failed = h.store.refresh(resource, params).then(
    () => done.push("ok"),
    (error) => done.push(error.message),
  );
  reads[2].reject(new Error("offline"));
  await failed;
  assert.deepEqual(done, ["ok", "offline"]);

  leave();
  await h.advance(60_000);
  await h.store.refresh(resource, params);
  assert.equal(reads.length, 3, "nothing held, nothing read");
});

test("clear drops every entry, held or not", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.store.clear();
  assert.equal(h.store.snapshot(resource, params).loading, true);
  assert.equal(reads[0].signal.aborted, false, "its read had ended");
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 2, "a new entry reads again");
});

test("retry reads a failure again after its pause, up to its limit, and refresh waits for it", async () => {
  const h = harness();
  const busy = new Error("busy");
  const { resource, reads, answer } = counter({
    retry: { afterMs: 2_000, when: (error) => error === busy, limit: 1 },
  });
  h.store.subscribe(resource, params, () => undefined);
  reads[0].reject(busy);
  await h.settle();
  let snapshot = h.store.snapshot(resource, params);
  assert.equal(snapshot.retrying, true);
  await h.advance(1_999);
  assert.equal(reads.length, 1);
  await h.advance(1);
  assert.equal(reads.length, 2, "one retry after the pause");
  answer({ n: 1 });
  await h.settle();
  snapshot = h.store.snapshot(resource, params);
  assert.equal(snapshot.retrying, false);
  assert.deepEqual(snapshot.data, { n: 1 });

  // Busy again on the retry: the failure stands, the data stays.
  const outcome = [];
  const refreshed = h.store.refresh(resource, params).then(
    () => outcome.push("ok"),
    (error) => outcome.push(error.message),
  );
  reads[2].reject(busy);
  await h.settle();
  assert.deepEqual(outcome, [], "the refresh waits for the retry");
  await h.advance(2_000);
  reads[3].reject(busy);
  await refreshed;
  assert.deepEqual(outcome, ["busy"]);
  snapshot = h.store.snapshot(resource, params);
  assert.equal(snapshot.retrying, false);
  assert.equal(snapshot.error, busy);
  assert.deepEqual(snapshot.data, { n: 1 });
  await h.advance(60_000);
  assert.equal(reads.length, 4, "no more retries");

  // Another failure is not retried.
  h.resync();
  reads[4].reject(new Error("other"));
  await h.settle();
  assert.equal(h.store.snapshot(resource, params).retrying, false);
});

test("a read not answered within timeoutMs fails and the next one starts", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({ timeoutMs: 30_000 });
  h.store.subscribe(resource, params, () => undefined);
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  assert.equal(reads.length, 1, "queued behind the first");
  await h.advance(29_900);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(h.store.snapshot(resource, params).error.name, "TimeoutError");
  assert.equal(reads.length, 2, "the queued read starts");
  answer({ n: 1 }, 0); // too late: dropped
  answer({ n: 2 }, 1);
  await h.settle();
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 2 });
});

test("releaseMs of a resource holds its entry longer than the store's", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({ releaseMs: 600_000 });
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  leave();
  await h.advance(599_000);
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 1, "held: no read on return");
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
});

test("prefetch reads an entry ahead of its view and holds it", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.prefetch(resource, params);
  assert.equal(reads.length, 1);
  answer({ n: 1 });
  await h.settle();
  await h.advance(10_000);
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 1);
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
});

test("refresh with hold reads an entry nobody holds, once, and holds it", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const done = h.store.refresh(resource, params, { hold: true });
  assert.equal(reads.length, 1, "one read, not a read and a follow-up");
  answer({ n: 1 });
  await done;
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 1 });
  await h.advance(29_000);
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(reads.length, 1);
});

test("clear ends the old entries: a late leave or release does not touch the entry that replaced them", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const leaveOld = h.store.subscribe(resource, params, () => {});
  await h.advance(200);
  answer({ title: "old" });
  await h.settle();
  h.store.clear();
  const leaveNew = h.store.subscribe(resource, params, () => {});
  await h.advance(200);
  assert.equal(reads.length, 2, "the new subscriber reads its own data");
  answer({ title: "new" });
  await h.settle();
  leaveOld();
  await h.advance(60_000);
  assert.deepEqual(h.store.snapshot(resource, params).data, { title: "new" });
  leaveNew();
});

test("an announcement due sooner replaces a pending slower read", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({ readDelayMs: 4_000 });
  const leave = h.store.subscribe(resource, params, () => {});
  await h.advance(200);
  answer({ title: "a" });
  await h.settle();
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  assert.equal(reads.length, 1, "the event's read waits its delay");
  h.resync();
  await h.advance(0);
  assert.equal(reads.length, 2, "a resync reads at once");
  leave();
});

test("failedPollMs reads a failure again on its interval until a read succeeds", async () => {
  const h = harness();
  const { resource, reads, answer } = counter({
    fallback: { failedPollMs: 15_000 },
  });
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 1, "no poll while reads succeed");
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  reads[1].reject(new Error("offline"));
  await h.settle();
  assert.ok(h.store.snapshot(resource, params).error);
  await h.advance(14_999);
  assert.equal(reads.length, 2);
  await h.advance(1);
  assert.equal(reads.length, 3, "read again after the interval");
  h.setVisible(false);
  reads[2].reject(new Error("offline"));
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 3, "a hidden tab polls nothing");
  h.setVisible(true);
  await h.advance(0);
  assert.equal(reads.length, 4, "shown again, the overdue read runs");
  answer({ n: 2 });
  await h.settle();
  assert.equal(h.store.snapshot(resource, params).error, undefined);
  await h.advance(60_000);
  assert.equal(reads.length, 4, "a success ends the polls");
});

test("a view's pace that ends while the tab is hidden reads once when shown", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const leave = h.store.subscribe(resource, params, () => undefined, {
    pollMs: 1_500,
  });
  answer({ n: 1 });
  await h.settle();
  h.setVisible(false);
  await h.advance(10_000);
  assert.equal(reads.length, 1, "a hidden tab follows nothing");
  // The view's window ends: it subscribes again without its pace.
  leave();
  h.store.subscribe(resource, params, () => undefined);
  await h.advance(10_000);
  assert.equal(reads.length, 1);
  h.setVisible(true);
  await h.advance(0);
  assert.equal(reads.length, 2, "the reads the window missed, once");
  answer({ n: 2 });
  await h.settle();
  await h.advance(60_000);
  assert.equal(reads.length, 2);
});

test("a store that starts while the stream is not open polls as while it is down, until it opens", async () => {
  let open = false;
  const h = harness({}, { streamOpen: () => open });
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  await h.advance(20_000);
  assert.equal(reads.length, 2, "down from the start: the slow poll runs");
  answer({ n: 2 });
  await h.settle();
  open = true;
  h.streamOpen();
  await h.advance(60_000);
  assert.equal(reads.length, 2, "open: no poll");

  // Opening within the poll's interval costs no read.
  open = false;
  const quick = harness({}, { streamOpen: () => open });
  const second = counter();
  quick.store.subscribe(second.resource, params, () => undefined);
  second.answer({ n: 1 });
  await quick.settle();
  await quick.advance(5_000);
  open = true;
  quick.streamOpen();
  await quick.advance(60_000);
  assert.equal(second.reads.length, 1);
});

test("a held refresh of an entry nobody subscribes waits for a read that started after it", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  const leave = h.store.subscribe(resource, params, () => undefined);
  answer({ n: 1 });
  await h.settle();
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  assert.equal(reads.length, 2, "a read in flight");
  leave();
  let refreshed = false;
  const done = h.store
    .refresh(resource, params, { hold: true })
    .then(() => (refreshed = true));
  answer({ n: 2 }, 1);
  await h.settle();
  assert.equal(refreshed, false, "the older read does not answer it");
  assert.equal(reads.length, 3, "a read after the refresh asked");
  answer({ n: 3 }, 2);
  await done;
  assert.deepEqual(h.store.snapshot(resource, params).data, { n: 3 });
});

test("reads counts the reads answered with data; writes and failures do not raise it", async () => {
  const h = harness();
  const { resource, reads, answer } = counter();
  h.store.subscribe(resource, params, () => undefined);
  assert.equal(h.store.snapshot(resource, params).reads, 0);
  answer({ n: 1 });
  await h.settle();
  assert.equal(h.store.snapshot(resource, params).reads, 1);
  h.store.mutate(resource, params, () => ({ n: 2 }));
  assert.equal(h.store.snapshot(resource, params).reads, 1);
  h.emit("agent_session_completed", { workspaceId: "w1" });
  await h.advance(100);
  reads[1].reject(new Error("offline"));
  await h.settle();
  assert.equal(h.store.snapshot(resource, params).reads, 1);
});
