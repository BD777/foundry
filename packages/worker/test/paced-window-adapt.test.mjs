// DEV-402: a fixed 32 KiB window carried one window per round trip, so a reply
// to a get_file took 6-7 s per MiB on a 130 ms link (30 s once acknowledgements
// slowed) however fast the link was. The window now follows the link: it grows
// while acknowledgements come as quickly as the quickest ever did and shrinks
// when pieces start to queue. The link is simulated in virtual time.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ReliableSessionTransport,
  sendWebSocket,
} from "../dist/transport/transport.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const features = { pieces: true };
const floor = 32 * 1024;

/**
 * A link with `rttMs` of delay both ways and a bottleneck of `bytesPerMs`
 * that frames queue for. The server acknowledges each piece when it has it.
 */
function simulate({ rttMs, bytesPerMs, jitterMs = () => 0, options = {} }) {
  const state = {
    now: 0,
    rttMs,
    bytesPerMs,
    free: 0,
    inFlight: 0,
    peakInFlight: 0,
    acks: [],
    delivered: 0,
    lastArrival: 0,
    frames: 0,
  };
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(value, callback) {
      const frame = JSON.parse(value);
      const bytes = Buffer.byteLength(value);
      const start = Math.max(state.now, state.free);
      state.free = start + bytes / state.bytesPerMs;
      const arrival = state.free + state.rttMs / 2;
      state.lastArrival = Math.max(state.lastArrival, arrival);
      if (frame.type === "reply_chunk") {
        state.inFlight += bytes;
        state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
        state.delivered += frame.payload.data.length;
        state.acks.push({
          at: arrival + state.rttMs / 2 + jitterMs(state.frames++),
          id: frame.payload.id,
          seq: frame.payload.seq,
          bytes,
        });
        state.acks.sort((a, b) => a.at - b.at);
      }
      queueMicrotask(() => callback?.());
    },
  };
  const transport = new ReliableSessionTransport({
    now: () => state.now,
    ...options,
  });
  transport.bind(ws, features);
  /** Runs the link until every piece written has been acknowledged. */
  async function drain() {
    for (let guard = 0; guard < 200_000; guard++) {
      await settle();
      const ack = state.acks.shift();
      if (!ack) return;
      state.now = Math.max(state.now, ack.at);
      state.inFlight -= ack.bytes;
      transport.acknowledgePiece(ack.id, ack.seq, ws);
    }
    throw new Error("the simulated link never drained");
  }
  return { state, ws, transport, drain };
}

function reply(ws, bytes = 1_400_000) {
  sendWebSocket(
    ws,
    "resource_operated",
    { text: "x".repeat(bytes) },
    "reply_1",
  );
}

test("on a link with a long round trip the window grows and a MiB no longer takes seconds per round trip", async (t) => {
  // 130 ms round trip, 5 MB/s.
  const run = (options) => {
    const link = simulate({ rttMs: 130, bytesPerMs: 5000, options });
    reply(link.ws);
    return link;
  };
  const fixed = run({ pacedWindowMaxBytes: floor });
  await fixed.drain();
  const adaptive = run({});
  await adaptive.drain();
  const fixedMs = fixed.state.lastArrival;
  const adaptiveMs = adaptive.state.lastArrival;
  t.diagnostic(
    `1.4 MB, 130 ms, 5 MB/s: fixed window ${fixedMs.toFixed(0)} ms, adaptive ${adaptiveMs.toFixed(0)} ms, window ${adaptive.transport.pacedWindow()}`,
  );
  assert.ok(fixedMs > 4000, `a fixed window needs ${fixedMs.toFixed(0)} ms`);
  assert.ok(
    adaptiveMs < 2000,
    `the adaptive window needs ${adaptiveMs.toFixed(0)} ms`,
  );
  assert.ok(fixedMs / adaptiveMs > 3);
  assert.ok(adaptive.transport.pacedWindow() > 4 * floor);
});

test("on a slow uplink the window stays at its floor, as before", async (t) => {
  // 10 KB/s, 400 ms round trip.
  const link = simulate({ rttMs: 400, bytesPerMs: 10 });
  reply(link.ws, 200_000);
  await link.drain();
  assert.ok(
    link.state.peakInFlight <= 1.5 * floor,
    `${link.state.peakInFlight} bytes were in flight`,
  );
  assert.ok(link.transport.pacedWindow() <= 1.5 * floor);
  t.diagnostic(
    `10 KB/s, 400 ms: peak in flight ${link.state.peakInFlight} B, finished at ${link.state.lastArrival.toFixed(0)} ms`,
  );
  // And the link was kept busy: the transfer took about its serialization time.
  const ideal = (Buffer.byteLength("x".repeat(200_000)) * 1.01) / 10;
  assert.ok(link.state.lastArrival < ideal * 1.3, `${link.state.lastArrival}`);
});

test("where the link is the limit the window settles near what it carries, not at its maximum", async (t) => {
  // 1 MB/s, 100 ms round trip: about 100 KB fit in flight.
  const link = simulate({ rttMs: 100, bytesPerMs: 1000 });
  reply(link.ws, 6_000_000);
  await link.drain();
  const ideal = 6_100_000 / 1000;
  t.diagnostic(
    `1 MB/s, 100 ms: finished at ${link.state.lastArrival.toFixed(0)} ms (ideal ${ideal}), peak in flight ${link.state.peakInFlight} B, window ${link.transport.pacedWindow()}`,
  );
  assert.ok(link.state.lastArrival < ideal * 1.25, `${link.state.lastArrival}`);
  assert.ok(
    link.state.peakInFlight < 700_000,
    `${link.state.peakInFlight} bytes were in flight`,
  );
  assert.ok(link.transport.pacedWindow() < 600_000);
});

test("when acknowledgements slow down the window closes again", async (t) => {
  const link = simulate({ rttMs: 100, bytesPerMs: 8000 });
  reply(link.ws, 2_000_000);
  await link.drain();
  const open = link.transport.pacedWindow();
  assert.ok(open > 8 * floor, `open at ${open}`);
  // The route got slow: 600 ms round trip and a quarter of the bandwidth.
  link.state.rttMs = 600;
  link.state.bytesPerMs = 500;
  link.state.free = link.state.now;
  sendWebSocket(
    link.ws,
    "resource_operated",
    { text: "y".repeat(3_000_000) },
    "reply_2",
  );
  await link.drain();
  t.diagnostic(
    `window ${open} -> ${link.transport.pacedWindow()} after the route slowed`,
  );
  assert.ok(
    link.transport.pacedWindow() < open / 2,
    `closed from ${open} to ${link.transport.pacedWindow()}`,
  );
});

test("a new connection starts again from the floor", async () => {
  const link = simulate({ rttMs: 100, bytesPerMs: 8000 });
  reply(link.ws, 1_000_000);
  await link.drain();
  assert.ok(link.transport.pacedWindow() > floor);
  link.transport.unbind(link.ws);
  assert.equal(link.transport.pacedWindow(), floor);
});

test("the window never leaves its configured bounds", async () => {
  const link = simulate({
    rttMs: 200,
    bytesPerMs: 20000,
    options: { pacedWindowBytes: 8192, pacedWindowMaxBytes: 65536 },
  });
  reply(link.ws, 3_000_000);
  await link.drain();
  assert.ok(link.transport.pacedWindow() <= 65536);
  assert.ok(link.transport.pacedWindow() >= 8192);
  assert.ok(link.state.peakInFlight < 65536 + 4400);
});

test("occasional slow acknowledgements do not pin the window to its floor", async (t) => {
  // Every seventh acknowledgement is 300 ms late (a busy server loop, a bad hop).
  const jitterMs = (n) => (n % 7 === 6 ? 300 : 0);
  const run = (options) => {
    const link = simulate({ rttMs: 130, bytesPerMs: 5000, jitterMs, options });
    reply(link.ws);
    return link;
  };
  const fixed = run({ pacedWindowMaxBytes: floor });
  await fixed.drain();
  const adaptive = run({});
  await adaptive.drain();
  t.diagnostic(
    `jitter: fixed ${fixed.state.lastArrival.toFixed(0)} ms, adaptive ${adaptive.state.lastArrival.toFixed(0)} ms`,
  );
  assert.ok(
    adaptive.state.lastArrival < fixed.state.lastArrival / 2,
    `${adaptive.state.lastArrival.toFixed(0)} ms against ${fixed.state.lastArrival.toFixed(0)} ms`,
  );
});
