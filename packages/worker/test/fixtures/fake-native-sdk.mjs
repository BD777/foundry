// Stand-ins for the SDKs as the workspace runners drive them, loaded through
// fake-native-sdk-hooks.mjs: a long-lived Claude query answers each message
// pushed into it; Codex threads start or resume. They record what the runner
// asked for and never contact a provider.
export const calls = [];
/** Native sessions the fake Claude refuses to resume. */
export const refused = new Set();
/** Prompt text the fake Claude takes but never answers: its turn stays open. */
export const held = new Set();
/**
 * What a running fake Claude can change: nothing until `supported`. `refuse`
 * names the controls it refuses, with the reason. A call's `log` holds its
 * controls and prompts in the order they reached it.
 */
export const controls = { supported: false, refuse: {} };
let fresh = 0;

export function query({ prompt, options }) {
  const call = { sdk: "claude", options, prompts: [], log: [] };
  calls.push(call);
  const session = options.forkSession
    ? options.sessionId
    : (options.resume ?? `fresh-${++fresh}`);
  const stream = (async function* () {
    for await (const message of prompt) {
      call.prompts.push(message.message.content);
      call.log.push(["prompt", message.message.content]);
      if (refused.has(options.resume)) {
        yield {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [`No conversation found with session ID: ${options.resume}`],
          session_id: session,
        };
        continue;
      }
      yield { type: "system", subtype: "init", session_id: session };
      if (
        [...held].some((text) => String(message.message.content).includes(text))
      )
        continue;
      yield {
        type: "assistant",
        session_id: session,
        message: { model: "fake", content: [{ type: "text", text: "answer" }] },
      };
      yield {
        type: "result",
        subtype: "success",
        result: "answer",
        session_id: session,
      };
    }
    call.closed = true;
  })();
  // The MCP servers handed to the running process over its input stream.
  stream.setMcpServers = async (servers) => {
    call.mcpServers = servers;
    return { added: Object.keys(servers), removed: [], errors: {} };
  };
  if (controls.supported)
    for (const name of ["setModel", "applyFlagSettings", "setPermissionMode"])
      stream[name] = async (value) => {
        call.log.push([name, value]);
        if (controls.refuse[name]) throw new Error(controls.refuse[name]);
        return name === "setPermissionMode" ? { mode: value } : undefined;
      };
  return stream;
}

export class Codex {
  constructor(options) {
    this.options = options;
  }
  startThread(thread) {
    return this.thread("start", undefined, thread);
  }
  resumeThread(id, thread) {
    return this.thread("resume", id, thread);
  }
  thread(kind, id, thread) {
    const options = this.options;
    const threadId = id ?? `codex-fresh-${++fresh}`;
    return {
      id: threadId,
      run: async (input) => {
        calls.push({ sdk: "codex", kind, id, input, thread, options });
        return { finalResponse: "codex answer", items: [] };
      },
      // The model "fails-midway" streams: its turn fails while its process
      // runs on until the runner aborts it.
      ...(thread?.model === "fails-midway"
        ? {
            runStreamed: async (input, { signal }) => {
              calls.push({ sdk: "codex", kind, id, input, thread, signal });
              return {
                events: (async function* () {
                  yield { type: "thread.started", thread_id: threadId };
                  yield { type: "turn.failed", error: { message: "midway" } };
                  await new Promise((done) =>
                    signal.addEventListener("abort", done),
                  );
                })(),
              };
            },
          }
        : {}),
    };
  }
}

// Adapter seam: runtime tests stay offline when Codex uses its native control protocol.
export class CodexAppServerThread {
  constructor(command, env, config, options, id) {
    const client = new Codex({ codexPathOverride: command, env, config });
    return id && client.resumeThread
      ? client.resumeThread(id, options)
      : client.startThread(options);
  }
}
