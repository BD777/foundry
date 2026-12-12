import test from "node:test";
import assert from "node:assert/strict";
import {
  deviceCheckingPollMs,
  deviceConnectors,
  devicePairingProgress,
  pairingPollMs,
  workspaceDeviceConnectors,
} from "../src/live/resources/devices.ts";
import { connectorCatalog } from "../src/live/resources/connectors.ts";
import { readUntil } from "../src/live/poll-until.ts";

const device = (checking) => ({ deviceId: "d", online: true, checking });

test("a device list polls only while the server is still reading a device", () => {
  for (const resource of [deviceConnectors, workspaceDeviceConnectors]) {
    const pollMs = resource.fallback.pollMs;
    assert.equal(pollMs(undefined), undefined);
    assert.equal(
      pollMs({ devices: [device(undefined), device([])] }),
      undefined,
    );
    assert.equal(
      pollMs({ devices: [device(undefined), device(["aws"])] }),
      deviceCheckingPollMs,
    );
  }
});

test("the device list follows device status events and owner-only device data changes; the catalog is not polled", () => {
  assert.equal(deviceConnectors.changedBy.device_status_changed(), "read");
  assert.deepEqual(deviceConnectors.eventTypes, [
    "device_status_changed",
    "foundry_data_changed",
  ]);
  const dataChanged = deviceConnectors.changedBy.foundry_data_changed;
  assert.equal(
    dataChanged({ workspaceId: "", resources: ["devices"] }),
    "read",
  );
  assert.equal(dataChanged({ workspaceId: "" }), "read");
  assert.equal(
    dataChanged({ workspaceId: "w", resources: ["chats"] }),
    undefined,
  );
  assert.equal(connectorCatalog.fallback.whileStreamDown, false);
  assert.equal(connectorCatalog.fallback.pollMs, undefined);
});

test("pairing polls every two seconds, in a hidden tab too, until the token settles", () => {
  const { pollMs, pollWhenHidden } = devicePairingProgress.fallback;
  assert.equal(pollWhenHidden, true);
  assert.equal(pollMs(undefined), pairingPollMs);
  assert.equal(pollMs({ status: { state: "pending" } }), pairingPollMs);
  assert.equal(pollMs({ status: { state: "needs_consent" } }), pairingPollMs);
  for (const state of ["paired", "cancelled", "expired"])
    assert.equal(pollMs({ status: { state } }), undefined);
  assert.equal(pollMs({}), undefined, "a token that is not the caller's");
});

test("readUntil reads again after a failure it accepts and stops on the others", async () => {
  let reads = 0;
  const answer = await readUntil(
    async () => {
      reads += 1;
      if (reads < 3) throw new Error("busy");
      return "done";
    },
    { intervalMs: 1, retry: (cause) => cause.message === "busy" },
  );
  assert.equal(answer, "done");
  assert.equal(reads, 3);
  await assert.rejects(
    readUntil(
      async () => {
        throw new Error("final");
      },
      { intervalMs: 1, retry: (cause) => cause.message === "busy" },
    ),
    /final/,
  );
});
