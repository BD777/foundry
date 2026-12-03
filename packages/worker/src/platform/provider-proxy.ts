/**
 * Per-provider outbound proxy configuration for Agent processes, independent
 * of the Worker's own server-link proxy (worker-proxy.json).
 *
 * Stored in `provider-proxies.json` (0600) under the device state root, keyed
 * by model provider ID (e.g. `antigravity_local`, `claude_local`, `codex_local`,
 * or server/discovered/external profile IDs).
 *
 * Supports `http://`, `https://`, `socks5://` and `socks5h://` (with optional
 * credentials and NO_PROXY). Because agent CLIs (especially gRPC/Go and Node
 * undici clients) handle HTTP CONNECT proxies far more reliably than SOCKS5
 * environment variables, `socks5(h)://` entries are transparently bridged via
 * an on-demand loopback HTTP CONNECT forwarder on 127.0.0.1.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect as connectTLS } from "node:tls";
import {
  Agent,
  type Dispatcher,
  ProxyAgent,
  fetch as undiciFetch,
} from "undici";
import { SocksClient } from "socks";
import type {
  DeviceProviderProxy,
  NativeRuntimeId,
} from "@bd777/foundry-protocol";
import { foundryStatePath } from "./state-root.js";
import {
  hardenPrivateFile,
  tryReadJSONFile,
  writePrivateJSONAtomic,
} from "./storage.js";
import { registerKnownSecret } from "./secret-redaction.js";
import { describeProxy, validateProxyURL } from "./server-link/server-proxy.js";

export interface ProviderProxyConfig {
  url: string;
  noProxy?: string;
}

export type ProviderProxyStore = Record<string, ProviderProxyConfig>;

export const providerProxiesPath = (): string =>
  foundryStatePath("provider-proxies.json");

const loopbackNoProxyEntries = ["localhost", "127.0.0.1", "::1"] as const;

export function defaultSubscriptionProfileId(runtime: NativeRuntimeId): string {
  if (runtime === "antigravity") return "antigravity_local";
  if (runtime === "codex") return "codex_local";
  return "claude_local";
}

function normalizeProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new Error("Invalid provider ID.");
  }
  return trimmed;
}

export function validateProviderProxyURL(raw: string): string {
  try {
    return validateProxyURL(raw);
  } catch {
    throw new Error(
      "Invalid provider proxy: use http://, https://, socks5:// or socks5h://host:port (optional user:password@; no path/query).",
    );
  }
}

export function mergeSafeNoProxy(noProxy?: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const host of loopbackNoProxyEntries) add(host);
  if (noProxy) {
    for (const part of noProxy.split(/[\s,]+/)) add(part);
  }
  return out.join(",");
}

function matchesNoProxy(target: URL, noProxy: string): boolean {
  const host = target.hostname.toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return noProxy
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((entry) => {
      if (entry === "*") return true;
      const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry.toLowerCase());
      if (!match) return false;
      if (match[2] && match[2] !== port) return false;
      const pattern = match[1]!.replace(/^\[|\]$/g, "");
      const cleanHost = host.replace(/^\[|\]$/g, "");
      return pattern.startsWith(".") || pattern.startsWith("*")
        ? cleanHost.endsWith(pattern.replace(/^\*/, ""))
        : cleanHost === pattern;
    });
}

export function readProviderProxies(): ProviderProxyStore {
  const path = providerProxiesPath();
  const raw = tryReadJSONFile<Record<string, unknown>>(path);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  hardenPrivateFile(path);
  const valid: ProviderProxyStore = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!id.trim() || !entry || typeof entry !== "object") continue;
    const record = entry as { url?: unknown; noProxy?: unknown };
    if (typeof record.url !== "string") continue;
    try {
      const url = validateProviderProxyURL(record.url);
      const noProxy =
        typeof record.noProxy === "string" && record.noProxy.trim()
          ? record.noProxy.trim()
          : undefined;
      valid[id] = { url, ...(noProxy ? { noProxy } : {}) };
    } catch {
      // Skip malformed entry rather than breaking all providers.
    }
  }
  return valid;
}

export function getProviderProxy(
  providerId: string | undefined,
): ProviderProxyConfig | undefined {
  const id = providerId?.trim();
  if (!id) return undefined;
  return readProviderProxies()[id];
}

export function describeProviderProxy(
  providerId: string | undefined,
): DeviceProviderProxy | undefined {
  const config = getProviderProxy(providerId);
  if (!config) return undefined;
  return {
    proxy: describeProxy(config.url),
    ...(config.noProxy ? { noProxy: config.noProxy } : {}),
  };
}

export function reportedProviderProxies(): Record<string, DeviceProviderProxy> {
  const all = readProviderProxies();
  const out: Record<string, DeviceProviderProxy> = {};
  for (const [id, config] of Object.entries(all)) {
    out[id] = {
      proxy: describeProxy(config.url),
      ...(config.noProxy ? { noProxy: config.noProxy } : {}),
    };
  }
  return out;
}

export function setProviderProxy(
  providerId: string,
  rawUrl: string,
  noProxy?: string,
): DeviceProviderProxy {
  const id = normalizeProviderId(providerId);
  const url = validateProviderProxyURL(rawUrl.trim());
  const cleanedNoProxy = noProxy?.trim() || undefined;
  const all = readProviderProxies();
  all[id] = {
    url,
    ...(cleanedNoProxy ? { noProxy: cleanedNoProxy } : {}),
  };
  writePrivateJSONAtomic(providerProxiesPath(), all);
  return {
    proxy: describeProxy(url),
    ...(cleanedNoProxy ? { noProxy: cleanedNoProxy } : {}),
  };
}

export function clearProviderProxy(providerId: string): void {
  const id = normalizeProviderId(providerId);
  const all = readProviderProxies();
  if (!(id in all)) return;
  delete all[id];
  writePrivateJSONAtomic(providerProxiesPath(), all);
}

function registerProxySecrets(rawUrl: string): void {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      registerKnownSecret(rawUrl);
      registerKnownSecret(decodeURIComponent(parsed.password));
    }
  } catch {
    // Already validated before reaching here.
  }
}

async function openSocksSocket(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
) {
  const cleanHost = targetHost.replace(/^\[|\]$/g, "");
  const destination =
    proxyUrl.protocol === "socks5:" && !isIP(cleanHost)
      ? (await lookup(cleanHost)).address
      : cleanHost;
  const { socket } = await SocksClient.createConnection({
    proxy: {
      host: proxyUrl.hostname.replace(/^\[|\]$/g, ""),
      port: Number(proxyUrl.port || 1080),
      type: 5,
      ...(proxyUrl.username
        ? { userId: decodeURIComponent(proxyUrl.username) }
        : {}),
      ...(proxyUrl.password
        ? { password: decodeURIComponent(proxyUrl.password) }
        : {}),
    },
    command: "connect",
    destination: {
      host: destination,
      port: targetPort,
    },
    timeout: 30_000,
  });
  return socket;
}

const socksBridges = new Map<
  string,
  Promise<{ url: string; server: Server }>
>();

/**
 * Starts (or reuses) a loopback HTTP CONNECT + HTTP proxy server forwarding
 * over the configured SOCKS5/SOCKS5h proxy. Bound strictly to 127.0.0.1 and
 * unref'd so it never keeps a worker process alive.
 */
export function ensureSocksHttpBridge(socksUrl: string): Promise<string> {
  const normalized = validateProviderProxyURL(socksUrl);
  const existing = socksBridges.get(normalized);
  if (existing) return existing.then((entry) => entry.url);

  const proxyUrl = new URL(normalized);
  const starting = new Promise<{ url: string; server: Server }>(
    (resolve, reject) => {
      const server = createServer((req, res) => {
        // Plain HTTP proxy request (e.g. GET http://example.com/path HTTP/1.1)
        let target: URL;
        try {
          target = new URL(req.url ?? "");
        } catch {
          res.writeHead(400);
          res.end("Bad proxy request URL");
          return;
        }
        const port =
          Number(target.port) || (target.protocol === "https:" ? 443 : 80);
        void openSocksSocket(proxyUrl, target.hostname, port)
          .then((socket) => {
            const upstream = httpRequest(
              {
                method: req.method,
                host: target.hostname,
                port,
                path: `${target.pathname}${target.search}`,
                headers: req.headers,
                createConnection: () => socket,
              },
              (upstreamRes) => {
                res.writeHead(
                  upstreamRes.statusCode ?? 502,
                  upstreamRes.headers,
                );
                upstreamRes.pipe(res);
              },
            );
            upstream.on("error", () => {
              if (!res.headersSent) res.writeHead(502);
              res.end();
            });
            req.pipe(upstream);
          })
          .catch(() => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
      });

      server.on("connect", (req, clientSocket, head) => {
        const raw = req.url ?? "";
        const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(raw);
        if (!match) {
          clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          clientSocket.destroy();
          return;
        }
        const host = match[1]!;
        const port = Number(match[2]);
        void openSocksSocket(proxyUrl, host, port)
          .then((upstreamSocket) => {
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) upstreamSocket.write(head);
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
            const cleanup = () => {
              upstreamSocket.destroy();
              clientSocket.destroy();
            };
            upstreamSocket.on("error", cleanup);
            clientSocket.on("error", cleanup);
          })
          .catch(() => {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            clientSocket.destroy();
          });
      });

      server.on("error", (err) => {
        socksBridges.delete(normalized);
        reject(err);
      });

      server.listen(0, "127.0.0.1", () => {
        server.unref();
        const address = server.address();
        if (!address || typeof address === "string") {
          socksBridges.delete(normalized);
          server.close();
          reject(new Error("Failed to bind SOCKS5 HTTP bridge."));
          return;
        }
        resolve({ url: `http://127.0.0.1:${address.port}`, server });
      });
    },
  );

  socksBridges.set(normalized, starting);
  return starting.then((entry) => entry.url);
}

/**
 * Resolves the proxy environment variables for one provider on this device.
 * Returns an empty object when no per-provider proxy is configured, leaving
 * inherited environment variables untouched.
 */
export async function resolveProviderProxyEnv(
  providerId: string | undefined,
): Promise<Record<string, string>> {
  const config = getProviderProxy(providerId);
  if (!config) return {};
  registerProxySecrets(config.url);
  const parsed = new URL(config.url);
  const noProxy = mergeSafeNoProxy(config.noProxy);
  const httpProxyUrl =
    parsed.protocol === "socks5:" || parsed.protocol === "socks5h:"
      ? await ensureSocksHttpBridge(config.url)
      : config.url;
  return {
    HTTP_PROXY: httpProxyUrl,
    HTTPS_PROXY: httpProxyUrl,
    http_proxy: httpProxyUrl,
    https_proxy: httpProxyUrl,
    ALL_PROXY: config.url,
    all_proxy: config.url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

const providerDispatchers = new Map<string, Dispatcher>();

function providerDispatcherFor(rawUrl: string): Dispatcher {
  let dispatcher = providerDispatchers.get(rawUrl);
  if (dispatcher) return dispatcher;
  const parsed = new URL(rawUrl);
  if (parsed.protocol.startsWith("http")) {
    dispatcher = new ProxyAgent(rawUrl);
  } else {
    dispatcher = new Agent({
      connect(options, done) {
        void (async () => {
          const host = options.hostname.replace(/^\[|\]$/g, "");
          const port =
            Number(options.port) || (options.protocol === "https:" ? 443 : 80);
          const socket = await openSocksSocket(parsed, host, port);
          if (options.protocol !== "https:") {
            done(null, socket);
            return;
          }
          const tls = connectTLS({
            socket,
            host,
            servername: options.servername || (!isIP(host) ? host : undefined),
          });
          const failed = (error: Error) => done(error, null);
          tls.once("error", failed);
          tls.once("secureConnect", () => {
            tls.removeListener("error", failed);
            done(null, tls);
          });
          tls.setTimeout(30_000, () =>
            tls.destroy(new Error("Proxy target TLS handshake timed out")),
          );
          tls.once("secureConnect", () => tls.setTimeout(0));
        })().catch((error: Error) => done(error, null));
      },
    });
  }
  providerDispatchers.set(rawUrl, dispatcher);
  if (providerDispatchers.size > 16) {
    const oldest = providerDispatchers.keys().next().value!;
    const old = providerDispatchers.get(oldest)!;
    providerDispatchers.delete(oldest);
    void old.close();
  }
  return dispatcher;
}

/**
 * Fetches using the per-provider proxy when configured (honoring NO_PROXY),
 * or falls back to standard fetch when no proxy is configured for this provider.
 */
export async function providerFetch(
  providerId: string | undefined,
  input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const config = getProviderProxy(providerId);
  if (!config) return fetch(input, init);
  const target = input instanceof URL ? input : new URL(input);
  const noProxy = mergeSafeNoProxy(config.noProxy);
  if (matchesNoProxy(target, noProxy)) return fetch(input, init);
  registerProxySecrets(config.url);
  return (await undiciFetch(target, {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: providerDispatcherFor(config.url),
  })) as unknown as Response;
}
