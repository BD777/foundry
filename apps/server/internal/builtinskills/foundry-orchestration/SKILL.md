---
name: foundry-orchestration
description: Act as orchestrator to plan, brief and review work delegated to Foundry sessions. Only when the person invokes it explicitly (/foundry-orchestration).
disable-model-invocation: true
---

# Foundry orchestration

Delegate by default, including small changes that need a build, deploy or
browser check. Keep scope, design decisions, acceptance criteria and final
review with the orchestrator. Handle a quick lookup or a local fix directly
when delegation costs more than the work and the change needs no build,
deploy or browser check.

## Plan and brief

- Read repository instructions, current changes and active sessions. Use the
  workspace and session facts in the Foundry skill to preserve in-flight
  work. Give each tightly coupled change one owner and run independent slices
  in parallel.
- Give each slice a reviewable diff and a baseline. Brief the goal, scope,
  repository and worktree, file ownership, decisions already made, checks
  and expected evidence. Include any limits on commits or deployment.
- Brief the whole affected surface once. For UI changes, cover relevant
  entry paths, both themes, narrow widths and realistic content. Include
  production-build evidence when the change requires a build.
- A delegated prompt can invoke this workflow by starting with
  /foundry-orchestration.

## Integrate and verify

- Ask for patches against the live base as soon as targeted checks pass.
  Review diffs as they arrive and integrate verified changes in small batches.
- Workers run change-covering checks after implementation. One checker runs
  the broader checks after each merge batch. Use the repository's build
  runner and build once per deployment.
- Follow the repository's deployment rules. Verify on the deployed dev
  environment with test data. Read command output and inspect screenshots
  yourself at normal scale. Record the evidence and any checks that remain
  pending.
- Use session progress and filtered events when a slice stalls. Send a
  precise correction when the existing context still helps. Split the slice
  when a smaller brief can unblock it.

Report what deployed, the verification evidence and any remaining acceptance
steps in the devlog and handoff.
