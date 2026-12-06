# DEV-367 Assistant dispatch timing

The Assistant dispatch path now has a metadata-only diagnostic timeline. The research baseline and measurement gaps are described in the DEV-366 dispatch latency analysis. The timing hooks preserve the existing admission, scheduling, retry and native execution paths.

## Reading a trace

As the account that owns the inbox or session, call `GET /api/personal-agent/dispatch-timing?inboxId=<id>` or `GET /api/personal-agent/dispatch-timing?sessionId=<id>&inputId=<id>`. Omit the optional input ID to include all retained turns of a session. The endpoint follows explicit input edges through retries, item steer and dispatch operations. A trace selected by inbox or input includes only causally linked turns.

`spans` holds phases with local timestamps, IDs, available observed durations and counts. `hops` measures consecutive milestones on the same clock. Worker timestamps retain their device clock. When a batch contains acceptance, Server send and receive observations supply clock-offset bounds and a range for the handoff. Cross-host ordering uses the midpoint for display and remains approximate. The bounds include scheduling and transport uncertainty.

The Server keeps up to 8,192 observations for 30 minutes in a process-local ring. A restart clears it. Worker batches skip disk, retries and busy connections. The timeline stores identifiers, event times, sizes, and token counts. MCP result sizes count bytes written to the response, including its JSON envelope.

Claude stream starts and ends are observed SDK message boundaries. They exclude work before the first native message. Codex request windows are inferred from native output and tool notifications, and Antigravity planner records carry the native timestamp when available. Missing request boundaries and time to first token are unknown. Native tool milestones use existing emitted events. Foundry MCP records arrival, handling and response size at the Server. Full result sizes for native tools and runtime details the provider does not expose remain unknown.

## Verification

- Targeted Go tests passed on the feature source and the combined Server with DEV-366, including the inbox-to-target read-back, account isolation, wire coverage, and routing and MCP tests in the combined tree.
- Worker TypeScript compilation and 42 selected execution, transport, and usage tests passed. Contract generation check, contract and module audits, and formatting passed.
- CanWendeMac-mini stayed at 96–97% disk use during the build window. The builds used the byte-dev fallback. Dev serves Worker `0.5.7-dev.565.g4b05520d.local.1796579424`. cottoncpp reconnected and its running execution-host process loaded that version. sg-chaos reconnected on the same version and started its new execution host (PID 1267956). The prior host remained available to drain its active turns.
- Dev Server `be7961631f35` took over at 18:05:35 UTC on 2026-12-06 and passed `/healthz`. Its source includes DEV-366 at `c29a5b42`. The live timing check uses the released synthetic device and the existing `dev366-harbor` fixture.

## Live read-back

On 2026-12-07 CST, e2e-alice dispatched a read-only helper to the active `dev367-timing-test` workspace. The target completed with the expected test reply. The inbox endpoint returned 67 spans, including MCP handling, the target's Claude stream, and reported usage. Inbox `inbox_f36a788d97f81c071381666afbf06606`, operation `paop_407ab562444a5108e02e2b81a1721299`, target `sess_1796580561830248976`, and target input `2c75929f-bfc6-5d07-abe5-99a6a7b30f3b` identify the sample. The preliminary attempt against an archived fixture recorded `execution_configuration_unavailable`. That pending test operation was cancelled before the successful run.

| Milestone                    | Approx. seconds from inbox receipt |
| ---------------------------- | ---------------------------------: |
| Inbox receipt                |                               0.00 |
| Inbox dequeue                |                               1.05 |
| Coordinator queued to device |                               2.91 |
| Coordinator prompt submitted |                               3.81 |
| Dispatch operation received  |                              11.70 |
| Target session created       |                              12.22 |
| Target accepted by Worker    |                              12.76 |
| Target prompt submitted      |                              19.24 |
| Target first visible output  |                              21.80 |

The target took 2.557 seconds from prompt submission to its first visible output on the same Worker clock. Server-to-Worker offset bounds put inbox-to-output at 21.47–22.13 seconds. This is one validation run. To inspect a fresh trace, submit a dev test dispatch and read its inbox ID through the timing endpoint within the 30-minute retention window. Expect one linked chain ending in `native.first_output` on the target input.

[PR #353](https://github.com/BD777/foundry/pull/353) is open for review.
