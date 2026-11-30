const { createInterface } = require("node:readline");

const runtime = process.argv[2];
const args = process.argv.slice(3);
const send = (message) => console.log(JSON.stringify(message));

switch (args[0]) {
  case "--version":
    console.log(
      runtime === "claude" ? "2.1.332 (Claude Code)" : "codex-cli 0.172.0",
    );
    break;
  case "auth":
    send({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "fixture@example.test",
    });
    break;
  case "login":
    console.log("Logged in using ChatGPT");
    break;
  case "debug":
    send({ models: [{ slug: "fixture", display_name: "Fixture" }] });
    break;
  case "argv":
    send({ args: args.slice(1), cwd: process.cwd() });
    break;
  default: {
    let initialized = false;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (runtime === "claude") {
        if (message.type !== "control_request") return;
        send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {
              models: [
                {
                  value: "fixture",
                  displayName: "Fixture",
                  description: process.cwd(),
                },
              ],
            },
          },
        });
      } else if (message.method === "initialize") {
        send({ id: message.id, result: { userAgent: "fixture" } });
      } else if (message.method === "initialized") {
        initialized = true;
      } else if (message.method === "fixture/argv" && initialized) {
        send({ id: message.id, result: { args, cwd: process.cwd() } });
      }
    });
  }
}
