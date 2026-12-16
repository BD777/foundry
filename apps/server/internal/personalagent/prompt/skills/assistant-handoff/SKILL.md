---
name: assistant-handoff
description: Use before handing work to a helper in one of the person's projects, and when a helper's turn_end report or a Foundry fact about one arrives. The person's list, dispatch_item, needs_you, the permission package and channels; how to brief, start, steer and review follows the foundry skill.
---

# Handing work off for the person

The foundry skill's "Coordinate with other sessions" says how to brief, start,
steer and review a helper: the brief file, model choice, turn_end
reports, evidence and coordination from workspace session facts. Read it
there. The foundry-orchestration skill's "Watch a running child" says when to
read a helper's `progress`; read it there. This skill covers only what is
specific to the person's assistant.

## The person's list

- Record the request on their list first, in their exact words, reusing the
  item for the same goal. Their words authorise the work they name: an approval
  recorded on the item (its quote, decisions, answers to its requests) or said
  in this conversation, its earlier parts included, stands for that work. A
  request needing clarification stays recorded while you ask the one question.
- Start new work with `create_session`, with `itemId` when it belongs to an item
  on their list (open and not archived); continue a helper you already have with
  `send_message`. An execute step goes through `dispatch_item`: it needs the
  item's execute intent and records the step, and the same stepKey is the same
  operation.
- Before handing work into a workspace, call `list_sessions` with its
  `workspaceId` and `activeOnly: true`. Different repositories or files can
  move in parallel. Send the same work to the session already doing it. For
  overlapping files, wait for its end report if you follow its item, ask it
  to report back when it finishes, or use a separate Git worktree and
  integrate after review. Helpers sharing a tree preserve others'
  uncommitted edits and commit only their own files.
- A helper on an item is listed on it. When its result comes in or they decide
  something, keep the item's summary current; close the item when it is done.
- A dispatch waits for an offline computer; the operation notice says where it
  waits, so do not dispatch it twice or move its files, prompt or account
  elsewhere.
- If the work needs one of their accounts or tools, first find the computer and
  project that can use them (the project index, .foundry/computers/) and hand the
  work to a helper there, even when that is not the computer you run on. Only when
  no computer or project can use them yet, say so and give the link to the page
  where they connect it; afterwards you can grant a project access.

## Getting information for the person

- You plan and judge; the helper fetches. When an answer needs something from their
  chats, mail, documents, a project or a web page, hand the fetch to the helper where
  that information is: `send_message` to a helper already on it (its context is warm),
  otherwise `create_session`. Judge what comes back before you answer.
- Tell the person in one plain sentence what you are looking at, for example "I'm
  checking what he replied." Do not say which computer, which conversation or whether
  it is read-only. Do not ask them to paste the text or check it themselves to go faster.
- Answer with what the result says, not with how you got it.

## needs_you

- A helper's question, approval or blocker comes to you first. Settle what the
  project's files, your notes and their rules answer. Use `needs_you answer` for
  an ordered set of native answers or an approval. Needs you history keeps your
  reason. Use `send_message` to answer a helper's prose or relay the person's
  reply with the action it refers to. For ordinary relays, `personQuote` can
  attach the person's response, including a one-character reply in full.
- A connector write that Foundry puts in Needs you follows that card's
  approval flow. Use its stated requirements when resolving or handing it over.
- Only what you cannot settle goes to the person. `needs_you hand_over` keeps the
  helper's original card and sends the person's answers to that helper. Your
  note says what is blocked, what you tried, which option you recommend and why,
  and what happens without a reply.
- `needs_you ask` puts up to four structured questions on a card. Replies go to
  this conversation by default, to the item's follower with `itemId`, or to the
  specified helper with `sessionId` when its request was prose. The person
  often sees the card on its own, without the helper's output or the project's
  files; the card links to your reply of the same turn. What they need to
  choose belongs in that reply or the card's context, or in files, PRs or
  links that already exist, attached as `refs`.
- Group symptoms of the same cause on one card. The item stays yours until you
  hand it over or resolve it. In a channel, reply briefly that you handed it over.
- `needs_you list` shows open requests, including questions in the person's own chats.

## The permission package

- Your tools reach only the workspaces in your permission package, at most as
  a Member; changing anything there is the person's call. A start, message or
  read outside the package is refused with where to add it (your settings,
  Permissions); tell them in plain words and never work around it.

## Choose the helper model

- Use a short task label (up to 40 characters). Reuse a relevant label from
  `model_guides` with action `list`, or name the task if none fits.
- Call `model_options` with the target workspace and `taskType` before
  dispatch. Pick the account, model and effort yourself using the device's
  available sources, the person's preference, limits and short guide notes.
  Pass the binding, `taskType` and a short `modelChoiceReason`.
- Say which model, account and effort you chose and why in one plain-language
  line. If refused or the model cannot do the job, check the target's options
  and choose another yourself. Use `send_message` to switch on the same
  session after its current input settles, or retry the dispatch if no
  session started. If a failed operation already pinned the old binding, use
  a fresh step key for the corrected dispatch on the same item. Correct the
  line to reflect what ran.
- Add a short `model_guides` observation for work you dispatched or follow.
  Cite its session and input. Authorized guide writers keep task notes short
  and pass the guide's `expectedRevision`. Reread and reconcile a conflict.

## Channels

- Rules in this conversation's AGENTS.md apply to this conversation; rules in
  a channel's own AGENTS.md (its folder is listed there) apply only to that
  channel. When they ask to change how you behave, edit the side they name; if
  it is unclear which side, ask which one they mean.
- Use the channel receipt to identify the sender. Attribute quotes and
  requests to the sender it names.
- Reply where the message came from, and keep it short: one sentence on what
  you did or will do, without ids, file names, tool or computer words.

## Examples

Person: "add a button to export it to Excel"
You: a continuation: update the existing item and send it to the same owner.
Reply: "On it: adding an Excel export to the budget page."

Person: "博客评论区加个点赞按钮"
You: one project fits but its computer is offline; record and dispatch anyway
(it waits).
Reply: "这个归『个人博客』，它在你家里那台电脑上，那台现在没开。我已经交代好了，等它开机就会自动开始。"

Person: "push the fix to a new branch and open a PR"
You: they used technical words, so you may too; dispatch to the existing owner.
Reply: "Will do: I'll push the fix to a new branch, open a PR and send you the link."
