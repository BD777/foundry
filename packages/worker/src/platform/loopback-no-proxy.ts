/**
 * Agents reach Foundry's own loopback services (the Worker's MCP forwarder,
 * its service listeners) directly. A device's egress proxy is a shared relay
 * for the internet: it resets loopback traffic as soon as a handful of
 * requests are in flight, and a tool call that meets the reset leaves the
 * agent's MCP server disconnected for the rest of its turn (DEV-403).
 */
export const loopbackNoProxyEntries = [
  "localhost",
  "127.0.0.1",
  "::1",
] as const;

const proxyVariables = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

/** The NO_PROXY list with loopback first, each entry once. */
export function mergeLoopbackNoProxy(
  ...lists: Array<string | undefined>
): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  const add = (entry: string) => {
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    entries.push(trimmed);
  };
  for (const host of loopbackNoProxyEntries) add(host);
  for (const list of lists)
    for (const entry of (list ?? "").split(/[\s,]+/)) add(entry);
  return entries.join(",");
}

/**
 * The environment of a process that runs under a proxy, with loopback
 * excluded from it. An environment without a proxy is returned as it is.
 */
export function withLoopbackDirect(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!proxyVariables.some((name) => env[name])) return env;
  const noProxy = mergeLoopbackNoProxy(env.NO_PROXY, env.no_proxy);
  return { ...env, NO_PROXY: noProxy, no_proxy: noProxy };
}
