---
name: foundry
description: Use Foundry to read other sessions and what they changed, inspect native chats and Issues, or start, steer or verify sessions across workspaces and devices. Use for the person's items, Needs you requests, model options, connected accounts and durable work. Recognizes Foundry IDs (sess_…, native_claude_…, native_codex_…, iss_…, ws_…, dev_…) and chat links (/chats/<id>).
---

# Foundry

Foundry runs Claude Code, Codex and Antigravity on connected devices. Sessions
act for the person who started them, directly or through another session.
Foundry enforces workspace and connector permissions. Tool responses explain
refusals and required approvals.

`$FOUNDRY_SESSION_ID` and `$FOUNDRY_WORKSPACE_ID` identify this session and
workspace. The web app links IDs in replies. To display an image, save it
under `$FOUNDRY_WORKSPACE/.foundry/attachments/` and write
`<image path="its absolute path">`.

## Sessions and devices

- `list_workspaces` shows accessible workspaces and their devices. Sessions in
  the same workspace share files. `list_sessions {"workspaceId":"ws_…","activeOnly":true}`
  shows queued, running and blocked sessions with recorded write paths. Independent changes can run in
  parallel. Separate worktrees isolate overlapping changes.
- `read_context` reads session summaries, progress, filtered events, changes
  and paged transcripts. Native chat IDs expose synced history for reading. Issue tools depend on server availability.
  [Diagnosing sessions](references/diagnosing.md) explains states and errors.
- `create_session` starts a session on the target workspace's device.
  `send_message` steers an existing session. A child starts with its prompt
  and attachments. Its turn-end reports can wake its creator with status,
  output and tool or file evidence. The optional `personQuote` field attaches
  attributed words from the conversation.
- `list_resources` shows devices, accounts and leaseable resources. See
  [Devices and accounts](references/device-and-accounts.md) for compute,
  browser and screen access, and connected account tools.

## Models

- `model_options` for the target workspace shows available accounts, observed
  headroom and guide notes. Pass `profileId`, model, effort, `taskType` and
  a short `modelChoiceReason` when dispatching. To change the binding, use
  `send_message` on the same session.
- `model_guides list` shows task labels in use. Reuse a relevant label or
  supply a short free-form label (up to 40 characters). Use `observe` to
  record evidence and pass `expectedRevision` when editing a guide. [Model providers](references/model-providers.md) covers
  account setup and checks.

## Items and the Assistant

- `read_list` pages the person's items across accessible workspaces.
  `update_list` edits items homed here. Adding an item or recording a
  decision takes the person's words. Home workspaces expose read-only
  `.foundry/items/<id>.md` files.
- An item's plan holds its measurable outcome and deliverables. Each
  deliverable has a checkable `doneWhen` and can link the finished output
  with `refs`; a file ref names the workspace holding it (`workspaceId`,
  default the item's home).
- `dispatch_item` starts or continues a helper for an item. Helpers linked by
  `itemId` can work across workspaces and report to the item's holder. Reports wait on the item when
  it has no reachable holder.
- The person's Assistant runs in a private workspace with planning and
  workspace tools and receives reports from its helpers. Device removal
  through `remove_device` requires the person's confirmation.
- `needs_you` opens decision cards and routes answers to the chat, item
  follower or helper. A child's native question can reach its creator as a
  Foundry question, answered with `send_message`.

## Connectors, skills and durable work

- `connector_instances` configures server-held connectors. The schema takes
  secrets as file references in `secretFiles`.
- `connector_packages` manages installations on devices and reports their
  progress. `edge_access` manages credentials for protected addresses.
- Library skill revisions are read-only. `checkout_skill` creates a workspace
  draft, `publish_skill` publishes it, and `set_skill_repository_source`
  connects device skill repositories.
- `create_scheduled_work` creates wake-ups or services that outlive the agent.
  Scheduled turns do not send turn-end reports to the session's creator.
  `list_session_work` pages records and shows confirmed status.
