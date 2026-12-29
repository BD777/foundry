import { randomUUID } from "node:crypto";
import type { AgentSession, TurnChoices } from "@bd777/foundry-protocol";
import { resolveSessionContextWindow } from "../../harness/context-window.js";
import type { AgentProfileLocalConfig } from "../../harness/profiles.js";
import { redactSecrets } from "../../platform/secret-redaction.js";
import { errorMessage } from "../../platform/utils.js";
import {
  activeCodexThreads,
  type ActiveCodexThread,
  type CodexTurnSettings,
} from "../session-state.js";
import {
  codexApprovalPolicy,
  codexApprovalsReviewer,
  codexReasoningEffort,
  codexSandboxMode,
  codexSpeed,
} from "./codex-options.js";

const choiceNames = [
  "model",
  "codexReasoningEffort",
  "codexSpeed",
  "codexSandboxMode",
  "codexApprovalPolicy",
] as const satisfies (keyof TurnChoices)[];

/**
 * The choices messages bring into a Codex turn (DEV-430). A turn Codex runs
 * keeps its own, so all of them wait for the next one. The thread is told
 * the model, effort and speed now: Codex may start that turn itself, for a
 * goal or a queued input.
 */
export class CodexTurnChoices {
  constructor(
    private session: AgentSession,
    private readonly profile: AgentProfileLocalConfig,
    private readonly entry: ActiveCodexThread,
  ) {}

  /** Returns what waits for the next turn, as the person reads it. */
  async take(choices: TurnChoices): Promise<string[]> {
    const { profile, session } = this;
    const next = { ...session };
    for (const name of choiceNames)
      if (choices[name]) Object.assign(next, { [name]: choices[name] });
    this.session = next;
    const model = (of: AgentSession) =>
      of.model?.trim() || profile.model?.trim() || "";
    const waiting: string[] = [];
    const changed = (
      label: string,
      read: (of: AgentSession) => string | undefined,
    ) => {
      const [from, to] = [read(session), read(next)];
      if (from === to) return undefined;
      waiting.push(`${label} ${from || "default"} → ${to || "default"}`);
      return to;
    };
    const settings: CodexTurnSettings = {
      model: changed("model", model),
      modelReasoningEffort: changed("effort", (of) =>
        codexReasoningEffort(of, profile),
      ),
      modelSpeed: changed("speed", (of) => codexSpeed(of, profile)),
    };
    changed("sandbox", (of) => codexSandboxMode(of, profile));
    // Automatic review is on-request with another reviewer.
    changed("approvals", (of) =>
      codexApprovalsReviewer(of, profile) === "auto_review"
        ? "auto-review"
        : codexApprovalPolicy(of, profile),
    );
    if (settings.model && (await this.needsSmallerWindow(settings.model)))
      settings.model = undefined;
    await this.updateLaterTurns(settings);
    return waiting;
  }

  private async updateLaterTurns(all: CodexTurnSettings): Promise<void> {
    const { entry } = this;
    const settings = Object.fromEntries(
      Object.entries(all).filter(([, value]) => value),
    );
    if (Object.keys(settings).length === 0 || !entry.thread.updateLaterTurns)
      return;
    try {
      await entry.thread.updateLaterTurns(settings);
    } catch (error) {
      // Foundry's next turn still starts with them.
      console.error(
        `[codex] thread ${entry.nativeSessionId} keeps its settings: ${redactSecrets(errorMessage(error)).slice(0, 300)}`,
      );
      return;
    }
    // The thread no longer runs as its key says, so no later turn finds it
    // by it: the next one resumes the thread as that turn is set up.
    if (activeCodexThreads.get(entry.key) !== entry) return;
    activeCodexThreads.delete(entry.key);
    entry.key = randomUUID();
    activeCodexThreads.set(entry.key, entry);
  }

  /**
   * Whether the thread's window would be too large for the model. Codex caps
   * it at what its own catalog knows of a model; an endpoint's model is only
   * known to the catalog Foundry starts Codex with.
   */
  private async needsSmallerWindow(model: string): Promise<boolean> {
    const { contextWindow, connectionType } = this.profile;
    if (connectionType !== "openai_compatible" || !contextWindow) return false;
    const window = await resolveSessionContextWindow(this.profile, model);
    return !window || window.tokens < contextWindow.tokens;
  }
}
