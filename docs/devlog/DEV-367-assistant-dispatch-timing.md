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
- CanWendeMac-mini stayed at 96–97% disk use during the build window. The builds used the byte-dev fallback. Dev serves Worker `0.5.7-dev.565.g4b05520d.local.1796579424`. cottoncpp reconnected and its running execution-host process loaded that version. sg-chaos daemon reconnected on the new package; its running turns still hold the prior execution host.
- The verified Server artifact preserves DEV-366 at `c29a5b42` and is staged for deployment. DEV-366 is still running its comparison cohort on the current dev Server and synthetic device. The e2e-alice run follows that handoff.
