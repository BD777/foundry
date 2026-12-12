import type {
  DeviceConnectorsView,
  DevicePairingStatus,
  WorkspaceDeviceConnectors,
} from "@bd777/foundry-protocol";
import {
  devicePairingStatus,
  getDeviceConnectors,
  getWorkspaceDeviceConnectors,
  isNotFoundForCaller,
} from "../../api";
import { defineLiveResource } from "../define";

/** How often a device the server is still reading is asked about again. */
export const deviceCheckingPollMs = 2_000;

const someChecking = (devices: ReadonlyArray<{ checking?: string[] }>) =>
  devices.some((device) => (device.checking?.length ?? 0) > 0);

/**
 * The person's devices with the connectors on them and each one's stored
 * reading (the server answers at once). Device status changes announce
 * themselves; a device the server is still reading answers later and is
 * asked about every few seconds meanwhile. A view that follows something it
 * started (an install) asks for a faster poll with useLive's `pollMs`.
 */
export const deviceConnectors = defineLiveResource<DeviceConnectorsView>({
  name: "deviceConnectors",
  scope: "device",
  read: () => getDeviceConnectors(false),
  changedBy: {
    device_status_changed: () => "read",
    // A device on no workspace is announced to its owner this way.
    foundry_data_changed: (payload) =>
      !payload.resources?.length || payload.resources.includes("devices")
        ? "read"
        : undefined,
  },
  fallback: {
    pollMs: (data) =>
      data && someChecking(data.devices) ? deviceCheckingPollMs : undefined,
  },
});

/**
 * The same list with the stale devices read again first (the server waits
 * for each device's tool, which can take a while). A tab reads it once as it
 * opens, so every mount is its own entry; the answer goes into
 * `deviceConnectors`.
 */
export const deviceConnectorsChecked = defineLiveResource<
  DeviceConnectorsView,
  { kind: string; mount: string }
>({
  name: "deviceConnectorsChecked",
  scope: "device",
  key: ({ kind, mount }) => `${kind}\u0000${mount}`,
  read: () => getDeviceConnectors(true),
  fallback: { whileStreamDown: false },
});

/**
 * One workspace's execution devices and their connector readings. The
 * server announces nothing here: while a device is being read, it is asked
 * about every couple of seconds.
 */
export const workspaceDeviceConnectors = defineLiveResource<
  WorkspaceDeviceConnectors,
  { workspaceId: string }
>({
  name: "workspaceDeviceConnectors",
  scope: "workspace",
  key: ({ workspaceId }) => workspaceId,
  read: ({ workspaceId }) => getWorkspaceDeviceConnectors(workspaceId),
  fallback: {
    whileStreamDown: false,
    pollMs: (data) =>
      data && someChecking(data.devices) ? deviceCheckingPollMs : undefined,
  },
});

/** How often an open Add device dialog asks where its token stands. */
export const pairingPollMs = 2_000;

/** A token in one of these states changes no more. */
export function pairingSettled(state: DevicePairingStatus["state"]): boolean {
  return state === "paired" || state === "cancelled" || state === "expired";
}

/** Where a pairing token stands; no status: it is not the caller's to see. */
export interface PairingProgress {
  status?: DevicePairingStatus;
}

/**
 * Where a pairing command's token stands, until it settles (a one-shot
 * operation the person finishes on another computer, so it keeps asking in
 * a hidden tab). A token that is not found for the caller ends the polling.
 */
export const devicePairingProgress = defineLiveResource<
  PairingProgress,
  { token: string }
>({
  name: "devicePairingProgress",
  scope: "account",
  key: ({ token }) => token,
  read: async ({ token }) => {
    try {
      return { status: await devicePairingStatus(token) };
    } catch (reason) {
      if (isNotFoundForCaller(reason)) return {};
      throw reason;
    }
  },
  fallback: {
    whileStreamDown: false,
    pollWhenHidden: true,
    pollMs: (data) =>
      data === undefined ||
      (data.status !== undefined && !pairingSettled(data.status.state))
        ? pairingPollMs
        : undefined,
  },
});
