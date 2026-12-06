# DEV-359 Antigravity Foundry MCP startup and retry

- Date: 2026-12-06 (Asia/Shanghai)
- Scope: Worker only
- Status: deployed to dev and verified on cottoncpp, pending user acceptance

## Incident

On cottoncpp, Antigravity 1.5.25 resumed turn 2 of `sess_1796491824838569050` under load. At 01:37:56.799 the CLI logged `Preloading 1 MCP servers of the session`. At 01:38:06.030 it logged `Failed to preload the session's MCP servers: context deadline exceeded`. The model continued with no Foundry tools. The bridge took about 1.3 s in isolation under the measured device load. The failure occurred during the CLI's ACP preload.

## Fix

The Worker registers Foundry in the turn-local native `config/mcp_config.json` beneath `--gemini-dir`. Passing `timeoutSeconds: 60` through the ACP stdio entry on agy 1.5.25 still hit its separate 10-second preload deadline. The native config avoids that deadline.

Foundry leaves Antigravity's `timeoutSeconds` unset. Google's docs list the defaults as “180 per tool call, 300 to connect” and say “A positive value, in seconds, replaces both limits.” The initial dev build set 60, which also cut the per-call limit from 180 to 60 seconds. The Worker now applies 60 seconds only to its own readiness wait, keeping Antigravity's native limits for calls such as `acquire_resource` and `operate_resource`. [Google Antigravity MCP server timeouts](https://antigravity.google/docs/mcp/#mcp-server-timeouts)

The stdio bridge still sends requests through the existing Worker MCP forwarder. It retrieves the session credential once from a loopback listener with a random URL. The listener closes before prompting, and the credential stays out of the native config and shell environment. The bridge writes the current connection's marker after flushing a successful `tools/list` result. The Worker waits up to 60 seconds per connection on both new and resumed sessions. On a missing marker it opens one new ACP connection with a fresh marker and resumes the same conversation. If still missing, it records a warning before sending the prompt. Cancellation interrupts the wait and closes the listener.

If Antigravity respawns the bridge after it has claimed its token, the replacement cannot authenticate until the next turn. On Linux, the same OS user could already read the previous environment-based token through the bridge's `/proc` entry. The one-time loopback handoff preserves that same-user trust boundary and keeps the token itself out of the environment.

## Verification

Real agy 1.5.25 and the signed-in profile on sg-chaos. The fixtures used isolated work directories and a synthetic MCP endpoint.

- Original ACP resume with a 15 s stdio delay returned `TOOL_UNAVAILABLE`. CLI log lines:
  ```text
  I1206 02:11:55.187016 session_handlers.go:547] Preloading 1 MCP servers of the session
  W1206 02:12:05.190117 session_handlers.go:551] Failed to preload the session's MCP servers: context deadline exceeded
  ```
- New session with native config and an immediate prompt returned `TOOL_UNAVAILABLE` with the 15 s server. An overlapping 2 s fixture reproduced the gap within the same turn: `tools/list` completed 789 ms after `session/prompt`, and the prompt still returned `TOOL_UNAVAILABLE` 3.47 s after the tool list arrived. With the Worker readiness wait, a new session completed `tools/list` at 18:17:48.663 UTC and called the fixture's `list_resources` at 18:17:57.929 UTC.
- Fixed Worker resume with a 15 s delayed `initialize`, using the real stdio bridge against the synthetic endpoint:

  ```text
  18:16:29.375Z MCP initialize
  18:16:44.376Z MCP initialize reply
  18:16:44.382Z MCP tools/list
  18:16:53.337Z EVENT Antigravity tool MCP Tool list_resources
  18:16:53.337Z MCP tools/call
  18:16:56.687Z RESULT DEV359_MCP_PROBE_OK
  ```

- Hung fixture on the initial dev build, with both the Worker readiness and native timeout set to 60 s. Both ACP connections attempted `initialize`. The CLI logged `MCP: 1 server(s) still connecting after 1m0s: foundry` before the prompt completed.

  ```text
  18:16:28.999Z MCP initialize
  18:17:30.345Z MCP initialize
  18:18:28.340Z EVENT Foundry tools unavailable warning Foundry tools did not load for this turn after reconnecting. Antigravity will continue without them.
  18:18:36.811Z RESULT DEV359_TURN_CONTINUED
  ```

- Worker project typecheck and package build completed on CanWendeMac-mini. The macOS sandbox could not identify runtime lease owners in the ACP tests. The same targeted hermetic Worker suite passed on Linux after correcting the attempt count in the fake ACP fixture (11/11).

### Timeout correction

The final-config hermetic suite passed 11/11 on sg-chaos. The fake ACP now asserts the absence of the native timeout even when the Worker uses a shorter test readiness budget.

On agy 1.5.25 in the isolated sg-chaos fixture, the native config omitted `timeoutSeconds`. ACP resumed the seeded conversation and the 15 s initialization completed. The model called the synthetic Foundry tool successfully. The resume log had no `Failed to preload` line.

```text
02:27:19.168418 Asia/Shanghai  Loading/Resuming session: cff78f1c-8d41-4213-abad-a6ef05c71c11
18:27:18.716Z MCP initialize
18:27:33.720Z MCP initialize reply
18:27:33.759Z MCP tools/list
18:27:42.299Z MCP tools/call
18:27:44.850Z RESULT DEV359_MCP_PROBE_OK
```

With the native timeout unset, the hung fixture also completed. It attempted `initialize` once per connection, warned after about 119 seconds, and the model returned `DEV359_TURN_CONTINUED` about 2.5 seconds later.

```text
18:27:18.788Z MCP initialize
18:28:19.467Z MCP initialize
18:29:18.072Z EVENT Foundry tools unavailable warning
18:29:20.598Z RESULT DEV359_TURN_CONTINUED
```

## Dev rollout

The Worker-only artifact `0.5.7-dev.539.gd4b7bc29.local.1796494670` was built on CanWendeMac-mini from `d4b7bc29` plus the DEV-359 implementation. Artifact checksums and both runtime source hashes were verified before the manifest swap. This initial dev release preceded the timeout correction. The prior release manifest is retained as `release.json.pre-DEV-359`.

Loaded execution hosts were verified directly after the Worker reconnected.

| Device           | DEV-359 execution-host PID |
| ---------------- | -------------------------: |
| CanWendeMac-mini |                      45597 |
| byte-dev         |                     658703 |
| byte-dev-sg      |                    1291360 |
| cottoncpp        |                    3096698 |
| limen-canada     |                    1647607 |
| macbook          |                      97910 |
| sg-chaos         |                    2833983 |

cottoncpp, limen-canada and sg-chaos also had older draining hosts at the time of inspection. The cottoncpp smoke test `sess_1796495003052189652` completed both turns on the deployed version. ACP logged `02:24:14.596236 Loading/Resuming session: 52f7068f-1187-47a0-996b-b0279b00141c` (Asia/Shanghai). At 18:24:29 UTC the session recorded `MCP Tool list_resources`. It returned eight online devices with compute resources and the session emitted `Antigravity finished` at 18:24:32 UTC.

LG-GRAM stayed online on `0.5.7-dev.535.g4b09ca55.local.1796490862`. Both updates failed during installation with `powershell.exe ETIMEDOUT` after npm completed. Compute `cmd.exe /c hostname` still returned `DESKTOP-VFOA4B2`. Windows installer follow-up was passed back to the DEV-356 session `sess_1796484195752101280`.

### Timeout correction rollout

Dev serves Worker `0.5.7-dev.539.gd4b7bc29.local.1796495232`, rebuilt and typechecked on CanWendeMac-mini. The fetched artifact passed SHA-256 checks, and the runner and fake ACP source hashes matched the local changes. The previous manifest is retained as `release.json.pre-DEV-359-timeout`.

| Antigravity device | Corrected execution-host PID |
| ------------------ | ---------------------------: |
| CanWendeMac-mini   |                        60139 |
| byte-dev           |                       667652 |
| cottoncpp          |                      3106259 |
| macbook            |                         4278 |
| sg-chaos           |                      2852824 |

byte-dev, cottoncpp and sg-chaos still had older draining execution hosts when checked.

## Acceptance

1. Start an Antigravity chat and ask it to call Foundry `list_resources`. Send the same request on a follow-up. Both turns should show a completed `list_resources` MCP call.
2. In a test environment with an MCP bridge that never answers `initialize`, verify one ACP reconnect, one `Foundry tools unavailable` warning, and a completed turn. The two readiness waits can add about two minutes to a turn.
