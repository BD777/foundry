# Live data: how the web keeps server data current

[Documentation index](README.md) · Roadmap: [CHAT-31](roadmap.md) · Web layering: [apps/web/src/ARCHITECTURE.md](../apps/web/src/ARCHITECTURE.md)

Status: built and deployed to dev 2026-12-13 ([DEV-418](devlog/DEV-418-live-data-refactor.md));
direction approved 2026-12-12 (the person: refactor only, no product or
interaction change; fewer requests, smoother operation). Open follow-ups:
CHAT-32, CHAT-33, CHAT-34 in the roadmap.

## Why

Measured on dev, 2026-12-12 (nginx `rt`/`urt` against the Server's
`slow request` log; sizes are gzip bytes on the wire):

- The Server answered almost everything in milliseconds. On a weak link
  (the person's exit via a proxy) the page pulled 5 MB in one minute; on one
  HTTP/2 connection a 65-byte `home-unread` waited 50 s behind ~1 MB answers.
- What fills the link: the archived chat list (up to 983 KB, every 15 s on
  the Chats page even with the archive closed, a new read while the last is
  still downloading); `/work` (up to 100 KB every 3 s, 1,051 items of which
  the panel shows the few `schedule`/`agent` ones); `pending-items` (91 KB
  every 20 s on every page, 23 of 233 items open); full prompts in every
  session list (68–76 % of those bodies); `agent-sessions/{id}` with every
  event (one 3.66 MB raw) where the caller discards them; `operations` with
  an unread `prompt` (72 %).
- About 20 features run their own `setInterval` + fetch. Each decides its
  own rate, visibility pause, in-flight handling and staleness, so the same
  mistakes repeat and nobody can see the page's total request budget.
- The stream routes by workspace only; data that belongs to a person
  (pending items, read state, unread chats, assistant unread, inbox) cannot
  be pushed, so it is polled.
- One 3.67 MB entry chunk (1.08 MB gzip); three lazy imports in the app.

## Principles

1. **One owner per server read.** Every piece of server data the web keeps
   current is declared once, as a _live resource_: its path, its scope, which
   stream events change it and how, and its fallback. Features read it
   through one hook; they never start timers or call its fetcher directly.
2. **Push says what changed; reads are conditional and shared.** An event
   either carries the new data (applied in place) or names the resource and
   key that changed (read again). Every read goes through `sharedReads`:
   one flight per path across tabs, `If-None-Match`, a 304 when unchanged.
3. **Polling is a fallback the live layer owns.** It runs only while the
   stream is down, or for state only a device knows and does not report
   (declared per resource, visible tab only). Never two reads of one path in
   flight; bursts collapse; a hidden tab reads nothing and catches up once
   when shown; a resync re-reads what is subscribed.
4. **Lists are summaries; detail is read when it is shown.** A list body
   carries what the list draws. Full text, events and history come from the
   detail read of the thing opened. Data a view does not show is not read
   until the view is shown.
5. **Code loads per page.** The first screen loads the shell and the page
   shown; other pages and heavy widgets load on demand.
6. **No visible difference.** Same data, same moments, same interactions.
   Any difference a person can see is a bug of this refactor.

## Web modules

```
features/*  components/*          (views: useLive(...) only)
        │
        ▼
live/                             NEW: the request catalog and its engine
  resources/<area>.ts             every live resource, one file per area
  live-store.ts                   cache, subscribers, single flight, fallback
  use-live.ts                     useLive / useLiveSelector / useLiveMutation
        │                │
        ▼                ▼
api/<area>.ts         stream/      (unchanged roles: paths + transport;
api/http.ts sharedReads            connection, tabs, dispatch, resync)
```

- **`live/resources/<area>.ts`** is the catalog: open these files to see
  every request the page keeps current. A resource is declared with
  `defineLiveResource`:

  ```ts
  export const pendingCounts = defineLiveResource({
    name: "pendingCounts",
    scope: "account", // account | workspace | session
    read: (_: void, signal) => getPendingCounts({ signal }), // api/pending.ts
    changedBy: {
      account_data_changed: (p) =>
        p.resources.includes("pendingItems") ? "read" : undefined,
    },
    fallback: { whileStreamDown: true },
  });
  ```

  `changedBy` maps an event type to `"read"` (read again, debounced),
  `{ apply(current, payload) }` (carried data, no read) or `undefined`.
  `fallback` is `{ whileStreamDown: true }` by default; a resource whose
  truth is on a device and is not reported declares
  `{ pollMs, while?(data) }` (for example workspace services while open,
  a knowledge job while running). A resource whose old poll also repaired a
  failed read declares `failedPollMs` (that interval, only while the last
  read failed).

- **`live/live-store.ts`** keeps one entry per (resource, params):
  subscriber count, data, error, revision. It subscribes to the stream for
  the event types the subscribed resources declare, debounces reads per
  entry, never starts a read while one is in flight (it queues exactly one
  follow-up), reads through `sharedGet` (cross-tab, 304), pauses on a hidden
  tab and reads once when shown if anything was announced meanwhile,
  re-reads on resync, runs declared fallback polls, and drops an entry a
  moment after its last subscriber leaves. One place implements all of it,
  with unit tests on a fake stream and clock.
- **`live/use-live.ts`**: `useLive(resource, params, { enabled })` returns
  `{ data, error, loading }`; `enabled: false` (view not shown) means no
  read at all. `useLiveMutation` lets an action write its answer into the
  entry, as the stream event would (ARCHITECTURE: a user action does not
  re-read).
- **`api/`** keeps every path and DTO; it does not know about liveness.
  **`stream/`** is unchanged apart from the new event kinds.
- **Workspace data** (`foundry-data` + `app/projections/`) already follows
  these principles and stays as is; `live/` is the same model for
  everything outside it. A later step may fold it in; not part of this work.
- **Clocks are not requests.** Live durations use `lib/use-shared-now.ts`.
- **Guard rail:** a new audit (`audit:live-reads`, in `pnpm audit:ui`) fails
  when a file under `features/` or `components/` both starts a timer and
  calls an `api/` read, or imports a fetcher that a live resource owns.
  One-shot operation polls (device sign-in, pairing, connector install,
  downloads) move into `live/` as `pollUntil(...)` resources so the
  catalog stays complete.

## Server modules

- **Account route.** `eventstream.Route` gains `Account string`: the message
  reaches streams whose `Reach.Account()` is that user (the reach already
  knows it). Session-scoped agent streams never receive account messages.
- **Change publishers, one per scope.** The existing `dataChanges`
  (`foundry_data_changed`, workspace, throttled 1/s) gets a sibling
  `accountChanges.changed(userID, resources...)` publishing
  `account_data_changed { resources, workspaceId? }`, throttled the same
  way, and `session_work_changed { workspaceId, sessionId }`. Publishing
  happens in the one write path of the owning service (pending items, chat
  read state, assistant inbox and items, session work including device
  reports), never in handlers, so no writer can forget it.
- **No broadcast without a workspace.** `foundry_data_changed` with
  workspace `""` (native archive, device reconnect) names the workspaces it
  concerns instead of making every browser re-read its chat and session
  lists.
- **Explicit views, old defaults kept.** Slim bodies are opt-in query views
  the web uses (`view=list`, `view=panel`, `/counts`); MCP tools, the CLI and
  devices keep today's default answers. New DTOs are contract models in
  `contracts/` (`pnpm generate:contracts`).
- **Every live read is cacheable.** Its handler answers through
  `writeCacheableJSON` (ETag, 304).

## Resource catalog

| Resource                                                       | Scope               | Today                                                                       | After: change signal                                                                                                                                                                                      | After: body                                                                                                                                                                                                                | Fallback                            |
| -------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Workspace data (`foundry-data`)                                | workspace           | push + reads, ETag                                                          | unchanged; no `""` broadcasts                                                                                                                                                                             | session prompts → preview (below)                                                                                                                                                                                          | stream down                         |
| Session work panel (`/work`)                                   | session             | 3 s poll, all items, hidden tab too                                         | `session_work_changed`; existing `Work …` events                                                                                                                                                          | `view=panel`: current `schedule`/`agent` items                                                                                                                                                                             | stream down                         |
| Pending counts                                                 | account             | inside the 91 KB list, 20 s, every page                                     | `account_data_changed[pendingItems]`                                                                                                                                                                      | `/pending-items/counts`: open, assistantOpen, noticeOpen, bySession                                                                                                                                                        | stream down                         |
| Pending items (full)                                           | account             | same 91 KB list everywhere                                                  | same                                                                                                                                                                                                      | unchanged body, read only on the Pending page, and the open items (`?state=open`) for the assistant's pages (read ahead on intent) and the chat bars (held on the Chats page while a chat has a request)                   | stream down                         |
| Chat read state                                                | account × workspace | 20 s poll                                                                   | `account_data_changed[chatReadState]` (PUT publishes; other tabs/devices hear it)                                                                                                                         | unchanged                                                                                                                                                                                                                  | stream down                         |
| Unread workspace chats                                         | account             | 20 s poll (Pending page)                                                    | same                                                                                                                                                                                                      | unchanged                                                                                                                                                                                                                  | stream down                         |
| Assistant home unread                                          | account             | 10 s poll, every page                                                       | `account_data_changed[assistantUnread]`                                                                                                                                                                   | unchanged                                                                                                                                                                                                                  | stream down                         |
| Assistant inbox                                                | account             | 3 s poll while unanswered                                                   | `account_data_changed[assistantInbox]`                                                                                                                                                                    | unchanged                                                                                                                                                                                                                  | stream down                         |
| Assistant item detail                                          | account             | 3 s poll while a turn runs + push                                           | existing session events of holder/helpers                                                                                                                                                                 | unchanged                                                                                                                                                                                                                  | stream down                         |
| Assistant items list (paged)                                   | account             | every lifecycle event re-reads every loaded page                            | `account_data_changed[assistantItems]` plus lifecycle events of helper sessions and sessions a listed row names; the paged list re-reads the pages it holds (no `ids=` read: a row that changed may move) | unchanged                                                                                                                                                                                                                  | stream down                         |
| Assistant operations                                           | account             | 146 KB                                                                      | `account_data_changed[assistantOperations]`                                                                                                                                                               | `view=list`: no `prompt`/`binding`                                                                                                                                                                                         | stream down                         |
| Archived chats                                                 | workspace           | 15 s poll on Chats page, two lists, up to 983 KB                            | `chats_changed` / archive events                                                                                                                                                                          | the count as a small read (`/agent-sessions/archive-count`) kept by the same events; rows read only while the archive view is shown, `view=list` (no prompt/input); an archived chat opened by link reads that one session | stream down                         |
| Linked sessions (`/links`)                                     | ids                 | 15 s poll, every page                                                       | session lifecycle events (they reach every viewable workspace)                                                                                                                                            | unchanged                                                                                                                                                                                                                  | stream down                         |
| Linked chat outcome                                            | session             | full session with every event                                               | lifecycle events                                                                                                                                                                                          | `events=none`                                                                                                                                                                                                              | —                                   |
| Assistant conversation sessions                                | workspace           | full workspace list filtered in the browser; 3 most recent with every event | lifecycle events                                                                                                                                                                                          | `role=personal_agent` on the server, `view=list`; `eventsLimit` for the detail                                                                                                                                             | stream down                         |
| Session lists (`agent-sessions`, foundry-data `agentSessions`) | workspace           | full prompt + input prompt                                                  | unchanged                                                                                                                                                                                                 | `view=list`: prompt preview + `promptTruncated`; the thread read carries the full input, which the transcript uses                                                                                                         | —                                   |
| Workspace services / tunnels                                   | workspace           | 3 s / 5 s, hidden tab too                                                   | none (device truth)                                                                                                                                                                                       | unchanged                                                                                                                                                                                                                  | `pollMs` while shown                |
| Settings jobs (knowledge, runs, maintenance, upkeep)           | account/workspace   | 3–10 s while a job runs                                                     | none yet                                                                                                                                                                                                  | unchanged                                                                                                                                                                                                                  | `pollMs` while shown and job active |
| Device connectors                                              | device              | 20 s while a device is offline                                              | `device_status_changed`                                                                                                                                                                                   | unchanged                                                                                                                                                                                                                  | stream down                         |
| Deployed build (`version.json`)                                | —                   | 10 min                                                                      | unchanged                                                                                                                                                                                                 | unchanged                                                                                                                                                                                                                  | unchanged                           |

Detail reads opened by the person (a chat's thread, an item, a file) stay
direct `api/` calls; they are not kept current except through the
resources above.

## Bundle

Route-level `lazy()` per page in `App.tsx`/`active-view.tsx` (Settings,
Assistant settings, Devices, Skills, Connectors, Workspaces, Pending,
Issues), heavy widgets on demand (diff viewer, Mermaid, the markdown
renderer's optional parts), `manualChunks` reviewed so a deploy that
changes app code does not change vendor chunks. Loading states use the
page's existing skeleton, so nothing new appears. Target: first screen
≤ 500 KB gzip.

## Delivery

Each step is deployable on its own and keeps the product unchanged.

1. **Slim bodies** (no new infrastructure): `view=list` for session lists
   and operations, `view=panel` for `/work`, `/pending-items/counts`,
   `events=none` / `eventsLimit` for linked chats and the assistant, archive
   rows only while the archive view is shown, single flight for the archive
   read. ETag on every polled read.
2. **`live/` engine + catalog**, moving each resource above into it
   (behaviour unchanged, polls still at today's rates), and the audit.
3. **Push**: account route, `account_data_changed`,
   `session_work_changed`, workspace-named data changes, narrowed item
   re-reads; switch each resource's fallback from its interval to
   stream-down.
4. **Bundle splitting.**

## Verification

- Unit: `live-store` on a fake stream and clock (single flight, debounce,
  hidden tab, resync, fallback start/stop, subscriber release); Go tests per
  new view (body equals today's minus the named fields), account routing
  (other users and agent streams do not receive), publish from each write
  path.
- Budget case in `scripts/e2e/web-e2e.mjs` (real Server + Worker + built
  Web + Chromium): an idle Chats page with a live chat for 3 minutes stays
  under 50 KB/min and 10 requests/min; idle Pending and Assistant pages the
  same; first-screen JS ≤ 500 KB gzip. Becomes a regression guard.
- Behaviour parity: the existing web e2e suite unchanged; a real-browser
  pass with Chromium throttled to 50 KB/s: switching chats < 3 s, counts and
  unread badges update within 2 s of the change in another tab and another
  browser.
