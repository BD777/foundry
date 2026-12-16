/**
 * `foundry mcp` — a stdio bridge to the server's Foundry tools (`/api/mcp`).
 *
 * The server owns the tool catalog and its policy; this bridge only carries
 * newline-delimited JSON-RPC between a stdio MCP client and that endpoint,
 * authenticated with the session token or this device's credential.
 */

import { writeFileAtomicAsync } from "../platform/storage.js";
import { FoundryClient, resolveConfig } from "./foundry-client.js";
import { errorMessage } from "../platform/utils.js";

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

export async function runMcpServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const tokenURL = process.env.FOUNDRY_MCP_SESSION_TOKEN_URL;
  const readyFile = process.env.FOUNDRY_MCP_READY_FILE;
  const tokenStarted = Date.now();
  let sessionToken: string | undefined;
  if (tokenURL) {
    const url = new URL(tokenURL);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
      throw new Error("Foundry MCP token source must use loopback HTTP.");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) sessionToken = (await response.text()).trim();
    if (!sessionToken) throw new Error("Missing Foundry MCP session token.");
  }
  const client = new FoundryClient(resolveConfig({ sessionToken }));
  const tokenFinished = Date.now();
  let initialized: { at: number; durationMs: number } | undefined;

  const forward = async (message: JsonRpcMessage): Promise<void> => {
    if (message.method === "tools/call" && message.params)
      message.params.arguments = client.toolArguments(
        message.params.arguments ?? {},
      );
    const started = Date.now();
    // The client sees a compact surface (core tools + foundry_tools); the
    // runner judging whether a turn can be repeated needs every tool's
    // annotation, so the marker carries the full catalog's read-only names.
    const readOnlyTools =
      readyFile && message.method === "tools/list"
        ? readOnlyToolNames(client)
        : undefined;
    let reply: unknown;
    try {
      reply = await client.mcp(message);
    } catch (error) {
      if (message.id === undefined || message.id === null) return;
      reply = {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32000,
          message: errorMessage(error),
        },
      };
    }
    if (reply === undefined) return;
    if (readyFile && message.method === "initialize")
      initialized = { at: started, durationMs: Date.now() - started };
    const line = JSON.stringify(reply) + "\n";
    const listed = reply as {
      id?: JsonRpcMessage["id"];
      error?: unknown;
      result?: { tools?: unknown };
    } | null;
    if (
      readyFile &&
      message.method === "tools/list" &&
      listed?.id === message.id &&
      !listed?.error &&
      Array.isArray(listed?.result?.tools)
    ) {
      await new Promise<void>((resolve, reject) =>
        output.write(line, (error) => (error ? reject(error) : resolve())),
      );
      await writeFileAtomicAsync(
        readyFile,
        JSON.stringify({
          token: { at: tokenStarted, durationMs: tokenFinished - tokenStarted },
          initialized,
          catalog: { at: started, durationMs: Date.now() - started },
          readOnlyTools: await readOnlyTools,
        }),
        { mode: 0o600, fsync: false, hardenParent: false, createParent: false },
      ).catch(() => undefined);
    } else {
      output.write(line);
    }
  };

  let buffer = "";
  for await (const chunk of input as AsyncIterable<Buffer | string>) {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line) continue;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      await forward(message);
    }
  }
}

/** Names of the tools whose definition carries MCP's readOnlyHint, from the
 * caller's full catalog; undefined when the catalog cannot be read. */
async function readOnlyToolNames(
  client: FoundryClient,
): Promise<string[] | undefined> {
  try {
    const reply = (await client.mcp(
      { jsonrpc: "2.0", id: "foundry-read-only-tools", method: "tools/list" },
      { surface: "full" },
    )) as {
      result?: {
        tools?: Array<{
          name?: unknown;
          annotations?: { readOnlyHint?: unknown };
        }>;
      };
    } | null;
    const tools = reply?.result?.tools;
    if (!Array.isArray(tools)) return undefined;
    return tools.flatMap((tool) =>
      typeof tool?.name === "string" && tool.annotations?.readOnlyHint === true
        ? [tool.name]
        : [],
    );
  } catch {
    return undefined;
  }
}
