# DEV-360 Keep Claude's native continuation during Worker rollover

## Incident

On December 5 UTC, Claude completed the visible turn in `sess_1796492279554452362` on cottoncpp and promised a follow-up once its background subagent finished. The session used Limen and native thread `c5c846dc-4573-4b59-a037-0032eea0fb93`.

| Time (UTC)              | Evidence                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 18:20:40                | Claude's visible turn ended while the subagent ran.                                                                                |
| 18:20:41 / 18:22:26     | A Worker update was requested and the daemon restarted. Host `foundry-execution-350d0bc70dc6b7cb` (`0.5.7-dev.535`) kept draining. |
| 18:23:36.778 / 18:23:38 | The native transcript received the terminal task notification. Foundry emitted “Subtask completed” and “Background tasks updated”. |
| 18:23:39.670            | The draining host logged `closed pid=3087116 … session=sess_1796492279554452362: Execution host handed the session over`.          |
| 18:23:42.693            | The transcript ended at the continuation's `api-request`. It contains no assistant reply.                                          |
| 18:23:46                | The old host logged `ended pid=3087116`.                                                                                           |

The terminal notification cleared the last running background task. Claude had yet to stream a message for the follow-up, so the old host saw an idle runtime and closed it. A timer has a comparable interval after Claude's `UserPromptSubmit` hook records its fire. `takeFire()` consumes that record when the continuation finishes.

## Fix

- A terminal task notification between turns protects the runtime while Claude starts the follow-up. The continuation result or a zero-turn task-notification bookkeeping result releases the hold.
- A timer prompt protects the runtime from the moment the tracker records the fire. Its result consumes the fire. Scheduled timers retain their existing rollover behavior.
- Both startup holds expire after 60 seconds without continuation output. The incident gap was about six seconds to the next model request, so one minute allows for startup and model latency while bounding the wait for a wakeup Claude never handles. A continuation that has started stays busy through its result.
- The grace applies to idle close and eviction, runtime reuse and release checks, resident busy display, native-work claims, and the host's busy, own-turn and boundary checks. The existing 30-second cap on holding new inputs still applies. A retired host with a resident agent must recheck for work before it stops.

## Verification and acceptance

The Worker regression replays the SDK stream captured for a background completion and checks the gap before the first continuation message. It checks runtime close, resident busy status, native-work claims, the snapshot fields consumed by the drain policy, follow-up and bookkeeping results, expiry, and timer prompt handling. `scripts/ci-worker-restart.mjs` restarts the same Worker entry mid-input. Its fake CLI produces one result per input and cannot send an independent task notification and delayed continuation. An equivalent test there would require both a new fake CLI scenario and a two-generation boot path. The captured stream and drain regression cover this ordering without those harness changes.

For acceptance, start a clearly marked test chat with Claude, launch a short background subagent, and let the initial chat turn finish. During an approved Worker rollover with the fixed host draining, the subagent should complete on that host, its follow-up answer should appear, and only then should the host close the runtime. Check the session's terminal task and completed follow-up events against the draining host's close log.

## Check and rollout evidence

- byte-dev (Linux), Node 22.22.2: Worker TypeScript compilation and all 72 targeted tests passed. The suite covered Claude timer turns, task results, background lifecycle, runner drain, host rollover, connector grants, and agent environment holds.
- CanWendeMac-mini, Node 26: Worker TypeScript compilation and all 37 targeted Claude and lifetime tests passed. The first broader macOS run had host/runner fixture failures; the equivalent Linux suite passed.
- Dev first served `0.5.7-dev.544.gb3e12e7c.local.1796526637`. Build base `b3e12e7c` includes the Windows Worker changes already serving on dev. The artifact's manifest matched the local Worker sources, including the pending DEV-359 changes, and deployment verified the package checksums.
- The live rollout check uses `0.5.7-dev.544.gb3e12e7c.local.1796526716`, a second build of the same Worker sources. This makes the patched `…6637` host drain a real test chat. Both sg-chaos and cottoncpp accepted update requests at 03:14:33 UTC.

Both devices reconnected on the dev release `0.5.7-dev.544.gb3e12e7c.local.1796526716`. The running systemd units and host identities resolved to that package's `dist/execution-host/main.js`.

| Device    | Reconnected (UTC) | Loaded execution host                |     PID |
| --------- | ----------------- | ------------------------------------ | ------: |
| sg-chaos  | 03:15:01          | `foundry-execution-5eea93c2bcff0191` | 3753142 |
| cottoncpp | 03:15:37          | `foundry-execution-f4733a1af3b6b6c7` | 3751442 |

### Live Claude rollover on sg-chaos

Marked test chat `sess_1796526851543258063` used Limen Sonnet. Its subagent put the 85-second sleep into a background command, so the final wakeup included command and subagent completion. The previous attempt `sess_1796526808646711460` was canceled because it was an agent-started session, which keeps its original turn open for background work.

| Time (UTC)   | Evidence                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 03:14:14.790 | `foundry-execution-d0300e95dadb8cb7` (`…6637`, host PID 3746807) logged Claude process PID 3751256 starting for the test chat. |
| 03:14:23     | The first chat turn ended with `DEV360 task launched`.                                                                         |
| 03:14:59.715 | The old host's `retiring` marker was written with the sleep still running.                                                     |
| 03:15:51–52  | Session events reported the command and subagent completed successfully.                                                       |
| 03:15:53.876 | The continued background turn began.                                                                                           |
| 03:15:54.183 | The completed turn's `timerFire.response` was `DEV360-CONTINUATION-OK`.                                                        |
| 03:15:54.537 | The old host logged `closed pid=3751256 … session=sess_1796526851543258063: Execution host handed the session over`.           |

The live run establishes that the completion and answer crossed a real rollover on the fixed host. The hermetic regression exercises an idle-close attempt specifically between receipt of the notification and the first continuation message.
