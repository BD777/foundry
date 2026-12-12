import type { ExternalAccountLogin } from "@bd777/foundry-protocol";
import { getExternalAccountLogin } from "../../api";
import { errorText } from "../../lib/errors";
import { defineLiveResource } from "../define";

/**
 * Where a device sign-in stands: the login read until it completes, fails or
 * expires. One-shot operations the person finishes in another tab (they
 * authorize on the provider's page), so they poll in a hidden tab too, at the
 * interval the login names (at least two seconds).
 */
export interface AccountLoginRead {
  login: ExternalAccountLogin;
  /** A read failed: polling stops and the caller shows why. */
  error?: unknown;
}

export interface AccountLoginParams {
  /** The login being followed; params with the same id share the entry. */
  id: string;
  /** What the operation answered when it started: the entry's first value. */
  seed: ExternalAccountLogin;
}

const minIntervalMs = 2_000;

const expired = (login: ExternalAccountLogin): boolean =>
  Boolean(login.expiresAt) && Date.now() >= Date.parse(login.expiresAt!);

const intervalMs = (login: ExternalAccountLogin, fallbackSeconds: number) =>
  Math.max(2, login.intervalSeconds ?? fallbackSeconds) * 1000;

/**
 * The poll of a Cloudflare sign-in (its start answers the first reading):
 * every answer replaces the login; a failed read ends the poll and stays in
 * `error` until a refresh reads again.
 */
export const cloudflareSignInLogin = defineLiveResource<
  AccountLoginRead,
  AccountLoginParams
>({
  name: "cloudflareSignInLogin",
  scope: "account",
  key: ({ id }) => id,
  read: async ({ id, seed }, _signal, current) => {
    // The start's answer is the first reading; the next one is due after the
    // login's interval.
    if (!current) return { login: seed };
    try {
      return { login: await getExternalAccountLogin(id) };
    } catch (error) {
      return { login: current.login, error };
    }
  },
  fallback: {
    whileStreamDown: false,
    pollMs: (data) =>
      data && !data.error && data.login.status === "pending"
        ? Math.max(minIntervalMs, (data.login.intervalSeconds ?? 2) * 1000)
        : undefined,
    pollWhenHidden: true,
  },
});

/**
 * The poll of a QR sign-in (Feishu): the start's answer is the first
 * reading, each answer is merged over the last, a read after the login
 * expired is not made, and a failed read ends the login as failed.
 */
export const externalAccountLogin = defineLiveResource<
  AccountLoginRead,
  AccountLoginParams
>({
  name: "externalAccountLogin",
  scope: "account",
  key: ({ id }) => id,
  read: async ({ id, seed }, _signal, current) => {
    if (!current) return { login: seed };
    if (expired(current.login)) return current;
    try {
      const next = await getExternalAccountLogin(id);
      return { login: { ...current.login, ...next } };
    } catch (cause) {
      return {
        login: { ...current.login, status: "failed", error: errorText(cause) },
      };
    }
  },
  fallback: {
    whileStreamDown: false,
    pollMs: (data) =>
      data && data.login.status === "pending" && !expired(data.login)
        ? intervalMs(data.login, 0)
        : undefined,
    pollWhenHidden: true,
  },
});
