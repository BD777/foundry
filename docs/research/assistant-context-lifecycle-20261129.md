# How products manage the live context of one long-running personal-agent conversation

Research date: 2026-11-29. Labels used below: **[V-src]** means checked in source code at the named commit. **[V-doc]** means checked in official docs. **[2nd]** means a secondary or third-party source. **[Inf]** means my own inference.

Source checkouts (shallow clones, 2026-11-29):

- OpenClaw: github.com/openclaw/openclaw @ e36ee79b
- Hermes Agent: github.com/NousResearch/hermes-agent @ 4b886647
- Codex: github.com/openai/codex @ 8b2a4a4
- NanoClaw: github.com/nanocoai/nanoclaw @ 6b57f87
- HappyClaw: github.com/riba2534/happyclaw @ 3264a4e

---

## 1. OpenClaw (formerly Clawdbot / Moltbot): the most relevant precedent

### Session model [V-doc, V-src]

- **Sessions are keyed by source.** By default all DMs collapse into one **main session**, keyed `agent:<agentId>:main`.
  - `session.dmScope` takes `main` (the default), `per-peer`, `per-channel-peer` or `per-account-channel-peer`.
  - Groups get their own sessions (`session.groupScope: per-group`, the default).
  - Every cron run gets a fresh session.
  - `session.identityLinks` merges one person's identities across channels.
  - Docs: https://docs.openclaw.ai/concepts/session and `docs/concepts/main-session.md`.
- **The main session is "one rolling conversation across all your channels"** (main-session.md). In the web UI it is the **Home** page. Heartbeats wake it, and child sessions and group activity flow into it as coalesced notices.

### Reset policy, and the key history [V-src]

- `src/config/sessions/reset-policy.ts`:
  - `DEFAULT_RESET_MODE = "none"`, `DEFAULT_RESET_AT_HOUR = 4`, `DEFAULT_IDLE_MINUTES = 0`.
  - Modes are `none`, `daily` (`session.reset.atHour`, local time on the gateway host) and `idle` (`session.reset.idleMinutes`).
  - If both daily and idle are set, whichever expires first wins.
  - Daily freshness is measured from `sessionStartedAt`; idle freshness from `lastInteractionAt`. Heartbeat, cron and exec events do not extend idle freshness.
  - Overrides: `resetByType` (`direct`/`group`/`thread`), `resetByChannel`, and `session.resetTriggers` (phrases that force a reset).
- **Staleness is checked lazily**, when the next inbound message is admitted. No timer fires. The message that triggers the reset runs in the new session.
- **History of the default:**
  - 2026.1.20 (#1146): added the daily reset, defaulting to **4am local**.
  - 2026.8.1 (PR #111140, "feat: disable automatic session resets by default"): the default became `none`. The PR's rationale: the 04:00 rollover "discards rolling session continuity even though session state persists in SQLite, compaction already bounds the active model context, and memory layers carry durable continuity … compaction becomes the natural context boundary, while automatic session rollover becomes opt-in."
  - Later changelogs (2026.10.10 #184157, 2026.11.5) keep earlier history available for recall and memory indexing after an automatic reset.
- **Manual resets:**
  - `/new` and `/reset` start a new live session id. The old transcript is kept and stays searchable under the same main-session key.
  - "Session lists show the current live conversation, not every historical session id behind it" (main-session.md).

### What carries across a reset [V-doc, V-src]

1. **`MEMORY.md`** (curated, long-term) and **`USER.md`** are injected into every fresh session. Injection is capped by `bootstrapMaxChars` (20000 per file) and `bootstrapTotalMaxChars` (60000 total).
2. **The `session-memory` hook.** It fires on `/new`, `/reset` and automatic rollover (`session:auto-reset`).
   - It saves the last **15** user and assistant messages to `memory/YYYY-MM-DD-HHMM.md`.
   - This is a filtered excerpt, not a summary. Slash commands, tool messages and inter-session text are dropped.
   - Source: `docs/automation/hooks/bundled-hooks.md`.
3. **`agents.defaults.startupContext`.** On a bare `/new` or `/reset`, a one-shot prelude for the first turn is built from recent daily notes:
   - `dailyMemoryDays: 2` (today and yesterday)
   - `maxFileChars: 1200`
   - `maxTotalChars: 2800`
   - Source: `src/config/schema.help.models.ts`.
4. **Retrieval:**
   - `memory_search` is hybrid vector plus keyword search over `memory/*.md`, with optional transcript indexing.
   - `sessions_search` and `sessions_history` read old transcripts.
   - `memory.search.rememberAcrossConversations` is on by default when `dmScope` resolves to `main`.
5. **Dreaming.** A nightly background consolidation, on by default since 2026.8.1. It promotes signals into `MEMORY.md` with provenance and writes a `DREAMS.md` diary. Untrusted content never auto-injects. Source: `docs/concepts/dreaming.md`, `memory-architecture.md`.
6. **Native Claude CLI backend** (relevant to Foundry). When OpenClaw has to start a fresh native Claude Code session inside an existing chat, earlier turns reach it "as a history notice rather than being replayed". Claude can then read them on demand through `sessions_history`. Source: `docs/gateway/cli-backends.md`.

### Compaction [V-doc, V-src]

- **Auto-compaction triggers** at the smaller of 85% of the window and the window minus the reserve. The reserve floor is 20,000 tokens (`DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR`). Compaction also runs on overflow.
- **Settings:**
  - `keepRecentTokens`: 20,000
  - `maxSummaryChars`: 16,000
  - `mode: "safeguard"`
  - an optional separate `compaction.model`
  - `maxActiveTranscriptBytes`: a byte guard, off by default
- **Memory flush before compaction.** A silent agent turn appends durable facts to today's daily note.
  - `memoryFlush.softThresholdTokens = 4000` before the compaction point.
  - `forceFlushTranscriptBytes = 2 MiB`.
  - Source: `src/auto-reply/reply/memory-flush-plan.ts`.
  - If the flush fails, compaction still runs.
- **Display.** Routine compaction is silent in channels (`notifyUser` is off by default). In web chat, a compaction renders as a history divider showing the reduction (`docs/web/webchat.md`).
- **The full transcript stays on disk.** Compaction only changes what the model sees.

### Pitfalls OpenClaw documents

- Daily-reset edge cases around DST (#142482).
- A long cron turn was aborted when a reset boundary passed mid-turn (fixed 2026.11.5).
- Provider-CLI conversations had to be exempted from the default daily boundary (2026.7.1 #97931).
- Transcript ids were rotated, which broke recall (fixed 2026.11.5).
- The project moved from daily reset to no reset, because forced resets broke continuity and created edge cases.

## 2. Hermes Agent (Nous Research) [V-src, V-doc]

- **No automatic reset.**
  - `developer-guide/gateway-session-lifecycle.md`: "No idle or daily reset settings are supported … Inactivity and wall-clock time never rotate a conversation."
  - Older versions had `session_reset` (idle 1440 min / daily 4am) [2nd: DeepWiki]. It now lives in a third-party plugin, `hermes-session-reset-policy`. That plugin's optional `carry_over` passes a short redacted excerpt of the previous conversation [2nd: hermes-agent.nousresearch.com/docs/plugins].
- **`/new` and `/reset`** create a new `session_id` and set `is_fresh_reset`. Before the reset, the agent "saves memories and skills from the expiring session".
- **Compression** (`cli-config.yaml.example`):
  - `threshold: 0.50` of the window, floored to 0.75 for windows under 512K.
  - `target_ratio: 0.20` sets the tail size; `protect_last_n: 20`; `protect_first_n: 3`.
  - The summary is capped at 12K tokens.
  - A gateway "hygiene" pass acts as a backstop at 85%.
  - Compression is silent on chat platforms (`progress_notices: false`).
  - `checkpoint_required` can block lossy compaction until a memory provider confirms a checkpoint.
- **Lineage.** Compression creates a _new continuation session_ linked by lineage, so titles go "my project" → "my project #2".
- **Memory.**
  - `MEMORY.md` is capped at 2,200 chars and `USER.md` at 1,375 chars.
  - Memory is a _frozen snapshot injected at session start_. Writes reach the prompt only in the next session.
  - `session_search` runs FTS5 over all transcripts in `~/.hermes/state.db`.
  - External providers such as Honcho or Mem0 run alongside the built-in memory.
- **The docs' own argument for boundaries** (`user-guide/sessions.md`, "Session hygiene: why you should still run /new"): "Memory only pays off at boundaries … In a never-ending session everything is still in context, so the agent has no reason to consult memory … Cost grows with history … A fresh session with distilled memory is almost always cheaper than a month-old thread." They recommend running `/new` at task or topic ends, "daily or per-project".

## 3. Other open-source personal agents

- **NanoClaw** (Claude Agent SDK per agent group or session, in containers) [V-src]:
  - Continuation is SDK `resume`, keyed on the session id stored in `outbound.db`.
  - `/clear` drops the continuation.
  - `maybeRotateContinuation` (`container/agent-runner/src/providers/claude-history.ts`) drops and archives a transcript larger than **12 MB** or older than **14 days** (env `CLAUDE_TRANSCRIPT_ROTATE_BYTES` / `_AGE_DAYS`). It also drops one whose transcript is gone; Claude Code's `cleanupPeriodDays` defaults to 30.
  - A PreCompact hook archives transcripts to `conversations/`.
  - On every _fresh_ context (startup, clear, compaction), a session-start hook injects `memory/index.md` and `system/definition.md`, each capped at 16k chars (`docs/memory.md`).
  - New or long-idle sessions get a backfill of up to 12 recent top-level messages from sibling sessions (`src/modules/cross-session-context/backfill.ts`).
- **HappyClaw** (riba2534/happyclaw, multi-user, Claude Agent SDK) [V-src]:
  - `/clear` resets the session.
  - `/fresh [notes]` is a "zero-summary window switch": a new SDK session plus a handoff message (`[HAPPYCLAW_FRESH_WINDOW_HANDOFF]`) holding notes, next focus and a light git snapshot. "Previous conversation history remains in the database and was not summarized."
  - The agent can call the same thing itself through an MCP tool, `fresh_window`, described as "Use when a stage of work is complete or context pressure is high" (`container/agent-runner/src/mcp-tools.ts`, `src/fresh-window.ts`).
  - Auto-compact window and percentage are set per agent profile.
- **nanobot (HKUDS)** [2nd]:
  - The old design consolidated once unconsolidated messages reached `memory_window` (100). It wrote `MEMORY.md` (always injected) and `HISTORY.md` (grep-searched) and kept the last half.
  - `/new` archives the unconsolidated tail, then clears.
  - Bugs: #1698 (`last_consolidated` was never saved), #2638 (unbounded growth, and `MEMORY.md` growing on every injection).
  - A newer "Dream" design consolidates in the background into `history.jsonl`, with git-versioned memory and `maxMessages` 120.
- **Letta** [V-doc partial, 2nd]:
  - The agent is perpetual. The in-context window holds pinned memory blocks plus messages; evicted messages remain retrievable.
  - Sleep-time / "dreaming" background agents rewrite memory after N steps or on compaction. A forum post gives `sleeptime_agent_frequency` default 5 [2nd]; the docs give no default.
  - "Conversations" are independent threads on the same agent.
- **Poke, Lindy:** I found no primary documentation on context lifecycle. Not covered.

## 4. Consumer assistants

- **ChatGPT** [V-doc: help.openai.com/en/articles/8590148]:
  - Saved memories are stored separately from chats.
  - "Reference chat history" pulls relevant context from past chats, with "no separate storage limit". The mechanism (summary or retrieval) is not disclosed.
  - Every chat is a separate context. Temporary chats neither read nor write memory.
  - Project-only memory scopes reference to the project.
  - Pulse is an overnight asynchronous synthesis from memory and chat history into daily cards [2nd: launch coverage].
- **Claude.ai** [V-doc: support.claude.com/…/11817273]:
  - Memory is saved "as a set of individual topics as you chat". The legacy version synthesized every 24h.
  - Each project has its own memory.
  - Chat search is RAG over past chats, and "will appear as tool calls".
  - Incognito chats are excluded.
  - New chat means new context.
- **Gemini** [V-doc, thin]: offers "memory of your past chats". The help page gives no mechanism.
- **The pattern** [Inf]: none of the consumer products keep one infinite context. The user starts new chats, and continuity comes from distilled memory plus retrieval over past chats.

## 5. Claude Code and the Agent SDK [V-doc: code.claude.com]

- **Auto-compaction.** On native 1M-window models (Opus 4.7+, Sonnet 5+, Fable) it fires at about **967K tokens**. Sonnet/Opus 4.6 without 1M compact at 200K.
  - Configure with `autoCompactWindow`, `/autocompact 500k`, `--autocompact` or `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (≥100K).
  - Source: model-config.md, "Default auto-compact thresholds".
  - **[Inf]** The ~370k-token Assistant session has therefore never hit auto-compaction, unless Foundry sets a window.
- **Idle compaction** (default true). It compacts once the conversation is ≥200K (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, minimum 100K), has been idle about 1h, and is on the 1h cache TTL.
  - It runs **only** in interactive terminal, VS Code or desktop sessions (settings-reference, `idleCompaction`).
  - **[Inf]** It does not apply to SDK-driven sessions.
- **What survives compaction** (context-window.md):
  - Re-injected from disk: project-root CLAUDE.md, unscoped rules, auto memory and skill descriptions.
  - Re-read: up to 5 recently modified files.
  - Skill bodies are capped at 5K per skill and 25K total.
  - SessionStart hooks with source `compact` run.
  - Hook-added context is summarized away.
- **`/clear`** is recommended "when switching to unrelated work. Old conversation crowds out the files you need next and costs tokens on every message."
- **Memory.** Every session "begins with a fresh context window". Auto memory loads the first 200 lines or 25KB of `MEMORY.md`.
- **SDK sessions** (agent-sdk/sessions):
  - `resume` takes a session id, `continue` picks the most recent, and `forkSession` copies history into a new id.
  - `persistSession: false` keeps nothing on disk.
  - `listSessions`, `getSessionMessages` and `tag_session` support session management.
  - `SessionStore` mirrors transcripts across hosts.
  - The docs suggest: "Don't rely on session resume. Capture the results you need … as application state and pass them into a fresh session's prompt. This is often more robust."
- **Messages API** [bundled claude-api skill reference; platform.claude.com returned 403 to fetches]:
  - Server compaction is `compact_20260112` (beta `compact-2026-01-12`, default trigger 150K).
  - Context editing is `clear_tool_uses_20250919` and `clear_thinking_20251015` (beta `context-management-2025-06-27`). Default trigger 100K input tokens, keeps 3 tool uses [2nd], with `exclude_tools`, `clear_at_least` and `clear_tool_inputs`.
  - The memory tool is `memory_20250818`, a client-implemented `/memories` directory.
  - The skill's guidance: "editing prunes stale turns, compaction summarizes … Memory is for cross-session persistence. Many long-running agents use all three."
- **Anthropic engineering guidance:**
  - "Effective context engineering" (anthropic.com/engineering/effective-context-engineering-for-ai-agents): context is "a finite resource with diminishing marginal returns" (context rot). "One of the safest lightest touch forms of compaction is tool result clearing". It also recommends structured notes, sub-agents and just-in-time retrieval.
  - "Effective harnesses for long-running agents" (…/effective-harnesses-for-long-running-agents): "compaction isn't sufficient". Each fresh session starts by reading a progress file and the git log.
- **Classifier symptom** [Inf, related to the reported problem]:
  - On Claude Opus 5.5 / Sonnet 5.5, safety classifiers can return `stop_reason: "refusal"` with categories such as cyber, bio and `reasoning_extraction` (claude-api skill reference).
  - The whole context goes with every request, so a stale risky artifact keeps being re-sent until it is compacted, cleared or rotated out.
  - Compaction can carry a summary of it forward. A fresh session with curated memory does not.

## 6. Codex CLI [V-src]

- **Auto-compact** defaults to **90%** of the context window, or `model_auto_compact_token_limit` if lower (`codex-rs/protocol/src/openai_models.rs`). A compaction keeps recent user messages up to 20,000 tokens plus a summary (`core/src/compact.rs`).
- **TUI commands:** `/new`, `/clear` (clear the terminal and start a new chat), `/compact`, `/resume`, `/fork`, `/recap`. Each thread is a separate rollout.
- **Memories** (`codex-rs/memories/README.md`), a stable feature that is **off by default** (`features/src/lib.rs`):
  - Phase 1 runs when a root session starts. It extracts `raw_memory` and `rollout_summary` from past threads that have been idle ≥6h and are ≤10 days old, two per startup.
  - Phase 2 consolidates them into `~/.codex/memories/`, which is git-baselined, using a sandboxed sub-agent.
  - Memories unused for 30 days drop out.

---

## Comparison

| System                       | Automatic live-context reset                                                              | Default                                 | Carried into fresh context                                                                                                                   | Within-session control                                                                      | UI                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| OpenClaw                     | none / daily (atHour) / idle (min), per type and channel; `/new`, `/reset`, resetTriggers | **none** since 2026.8.1 (was daily 4am) | MEMORY.md, USER.md; last 15 msgs → daily note; today and yesterday's notes (2800 chars); hybrid search + transcript recall; nightly dreaming | compaction at min(85%, window−20K), keep 20K tail, 16K-char summary, memory flush 4K before | one Home thread; compaction shown as a divider; list shows only the live session |
| Hermes                       | none (plugin adds idle/daily); `/new`, `/reset`                                           | none                                    | frozen MEMORY/USER snapshot; memories and skills saved before reset; FTS5 session_search                                                     | compress at 50% (floor 75% under 512K), last 20 / first 3 kept; new lineage session         | silent; lineage titles "#2"                                                      |
| NanoClaw                     | rotate if transcript >12MB or >14d; `/clear`                                              | on                                      | memory index + definition (16k each) on every fresh context; 12-message sibling backfill                                                     | Claude Code auto-compact; PreCompact archive                                                | continuous channel                                                               |
| HappyClaw                    | `/clear`, `/fresh`, agent tool `fresh_window`                                             | manual / agent-driven                   | handoff notes + next focus + git snapshot; history kept in DB                                                                                | per-profile auto-compact window                                                             | continuous; history kept                                                         |
| ChatGPT / Claude.ai / Gemini | user opens a new chat                                                                     | per chat                                | saved/topic memory; chat-history reference / RAG search; project scoping                                                                     | n/a                                                                                         | separate chats                                                                   |
| Claude Code / SDK            | `/clear`; SDK: new session vs resume                                                      | resume is opt-in                        | CLAUDE.md, auto memory (200 lines / 25KB), rules, hooks                                                                                      | auto ~967K on 1M models; idle compaction (interactive only)                                 | compaction notice                                                                |
| Codex                        | `/new`, `/clear`                                                                          | per thread                              | AGENTS.md; memories pipeline (off by default)                                                                                                | 90% auto-compact, 20K user-message tail                                                     | new thread                                                                       |

## Patterns that recur

1. **Keep the transcript, rotate the model context.** Everyone keeps full history on disk (SQLite or JSONL) and searchable (OpenClaw, Hermes, HappyClaw). A reset changes only what the model sees. The UI keeps one conversation, with markers for compaction or reset. OpenClaw shows only the live session; HappyClaw keeps the old history in the DB.
2. **Distill at the boundary.** Write memory before you lose context:
   - OpenClaw: flush 4K tokens before compaction; save the last 15 messages to a daily note on reset.
   - Hermes: save memories and skills before reset.
   - NanoClaw: archive on PreCompact.
   - HappyClaw: handoff notes.
   - Background consolidation adds to this: OpenClaw dreaming, Codex memories, Letta sleep-time, nanobot Dream, ChatGPT Pulse.
3. **Fresh contexts get small, bounded files plus retrieval, not replay.**
   - Curated index files with hard caps: Hermes 2.2K chars, OpenClaw 20K, NanoClaw 16K, Claude Code 25KB.
   - A small recent-days prelude (OpenClaw: 2 days, 2800 chars).
   - Search over old transcripts on demand. OpenClaw's Claude CLI backend sends a "history notice" rather than replaying turns.
4. **Time-based resets are fading in favour of compaction plus explicit or semantic boundaries.**
   - OpenClaw dropped its 4am default; Hermes removed idle/daily.
   - Both still recommend `/new` at task or topic ends. Hermes argues that a session that never ends defeats memory and raises cost.
   - NanoClaw uses a size/age guard (12MB / 14d) as a safety valve.
5. **Let the agent decide when to rotate.**
   - HappyClaw's `fresh_window` tool gives the agent a tool for task-boundary rotation, with a structured handoff.
   - Hermes `checkpoint_required` and OpenClaw `memoryFlush` make rotation safe by persisting first.
   - **[Inf]** This fits Foundry's rule that the agent owns semantic judgement. Foundry would supply the tool and the safety caps (size/age, as NanoClaw does). The agent would choose when to call it and write the handoff.
