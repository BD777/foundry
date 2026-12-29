import { randomUUID } from "node:crypto";
import type { TurnChoices } from "@bd777/foundry-protocol";
import {
  configuredWindow,
  resolveSessionContextWindow,
} from "../../harness/context-window.js";
import { profileRuntimeEnvironment } from "../../harness/profiles.js";
import { redactSecrets } from "../../platform/secret-redaction.js";
import { errorMessage } from "../../platform/utils.js";
import { claudeSettingsEnvironment } from "../session-launch-options.js";
import type {
  ActiveClaudeRuntime,
  ClaudeRuntimeLaunch,
} from "../session-state.js";
import {
  activeRuntimeKey,
  claudeLaunchChanges,
  claudeRuntimeLaunch,
  logClaudeRuntime,
  rekeyClaudeRuntime,
  type ClaudeLaunchChange,
} from "./active-runtimes.js";
import { claudeTurnOptions, type ClaudeTurnRun } from "./claude-launch.js";
import { claudePermissionModeAfterPlan } from "./claude-options.js";

/**
 * The person's choices on a Claude process that already runs (DEV-430):
 * the model, the effort and the permission mode, changed as Claude Code's
 * own `/model` changes them, from the next model request on.
 */

/**
 * How long a message waits for its choices. Claude Code asks the endpoint
 * about a model it does not know, and the server waits 8 s for the steer.
 */
const choicesLimitMs = 5_000;

const choiceOf = {
  model: "model",
  effort: "claudeEffort",
  permissionMode: "claudePermissionMode",
} as const satisfies Record<ClaudeLaunchChange["field"], keyof TurnChoices>;

/** The variables that tell Claude Code a model's context window. */
const windowVariables = [
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

/** The run as the session's next turn would assemble it with these choices. */
export async function claudeRunWithChoices(
  run: ClaudeTurnRun,
  choices: TurnChoices,
): Promise<ClaudeTurnRun> {
  const session = { ...run.session };
  for (const choice of Object.values(choiceOf))
    if (choices[choice]) Object.assign(session, { [choice]: choices[choice] });
  const model = session.model?.trim() || run.profile.model?.trim() || "";
  const profile =
    run.profile.contextWindow?.model === model
      ? { ...run.profile, model }
      : {
          ...run.profile,
          model,
          contextWindow: await resolveSessionContextWindow(run.profile, model),
        };
  const request = {
    ...run,
    session,
    profile,
    plan: run.plan && {
      ...run.plan,
      settings: {
        ...run.plan.settings,
        env: profileRuntimeEnvironment(profile, session),
      },
    },
  };
  const options = claudeTurnOptions(request, run.command);
  return {
    ...request,
    ...options,
    runtimeKey: activeRuntimeKey(
      "claude",
      run.workspacePath,
      session,
      profile,
      options.baseOptions,
    ),
  };
}

/** What a run's process is started with beside the person's choices. */
export function claudeSetupKey(run: ClaudeTurnRun): string {
  const {
    model: _model,
    effort: _effort,
    permissionMode: _mode,
    allowDangerouslySkipPermissions: _bypass,
    // Named after its content, the model's variables among it.
    settings: _file,
    ...options
  } = run.baseOptions;
  const { env: _env, ...settings } = run.flagSettings;
  return activeRuntimeKey(
    "claude",
    run.workspacePath,
    { ...run.session, model: undefined },
    { ...run.profile, model: undefined, contextWindow: undefined },
    { ...options, settings },
  );
}

/** What the runtime of a process started for `run` keeps of its choices. */
export function claudeRuntimeChoices(
  run: ClaudeTurnRun,
): Pick<
  ActiveClaudeRuntime,
  "launch" | "setup" | "settingsEnvironment" | "mayBypass"
> {
  return {
    launch: claudeRuntimeLaunch(run.profile, run.baseOptions),
    setup: claudeSetupKey(run),
    settingsEnvironment: settingsEnvironment(run),
    mayBypass: Boolean(run.baseOptions.allowDangerouslySkipPermissions),
  };
}

/**
 * Gives a running process the choices of `next`, or those `named` of them.
 * Returns the ones it does not run with; the next process starts with them.
 */
export async function applyClaudeChoices(
  runtime: ActiveClaudeRuntime,
  next: ClaudeTurnRun,
  named: (field: ClaudeLaunchChange["field"]) => boolean = () => true,
): Promise<ClaudeLaunchChange[]> {
  const to = claudeRuntimeLaunch(next.profile, next.baseOptions);
  const missing = () =>
    claudeLaunchChanges(runtime.launch, to).filter(({ field }) => named(field));
  const applying = (runtime.choosing ?? Promise.resolve()).then(() =>
    changeChoices(runtime, next, to, missing()),
  );
  runtime.choosing = applying.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ClaudeLaunchChange[]>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          missing().map((change) =>
            because(change, "Claude Code has not confirmed it yet"),
          ),
        ),
      choicesLimitMs,
    );
  });
  try {
    return await Promise.race([applying, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function changeChoices(
  runtime: ActiveClaudeRuntime,
  next: ClaudeTurnRun,
  to: ClaudeRuntimeLaunch,
  changes: ClaudeLaunchChange[],
): Promise<ClaudeLaunchChange[]> {
  if (changes.length === 0) return [];
  const waiting: ClaudeLaunchChange[] = [];
  for (const change of changes)
    try {
      // The default is what a new process takes from its settings.
      if (!to[change.field]) waiting.push(change);
      else {
        await changeChoice[change.field](runtime, next, to[change.field]);
        runtime.launch = {
          ...runtime.launch!,
          [change.field]: to[change.field],
        };
      }
    } catch (error) {
      logClaudeRuntime(`kept its ${change.field}`, runtime, error);
      waiting.push(because(change, errorMessage(error)));
    }
  const asStarted =
    claudeLaunchChanges(runtime.launch, to).length === 0 &&
    runtime.setup === claudeSetupKey(next) &&
    (!next.baseOptions.allowDangerouslySkipPermissions || runtime.mayBypass);
  rekeyClaudeRuntime(runtime, asStarted ? next.runtimeKey : randomUUID());
  return waiting;
}

const changeChoice: Record<
  ClaudeLaunchChange["field"],
  (
    runtime: ActiveClaudeRuntime,
    next: ClaudeTurnRun,
    value: string,
  ) => Promise<void>
> = {
  /**
   * The new model's context window goes with it: Claude Code reads the
   * variables as they are now, so the old model's window would hold for a
   * model it does not know. "0" is one it takes as not set; a variable left
   * out would keep the value the process started with.
   */
  async model(runtime, next, model) {
    const query = running(runtime);
    await query.setModel!(model);
    const before = runtime.settingsEnvironment ?? {};
    const env = {
      ...Object.fromEntries(
        windowVariables
          .filter((name) => name in before)
          .map((name) => [name, "0"]),
      ),
      ...settingsEnvironment(next),
    };
    try {
      await query.applyFlagSettings!({ env });
    } catch (error) {
      await query.setModel!(runtime.launch?.model || undefined);
      throw error;
    }
    runtime.settingsEnvironment = env;
    if (runtime.context)
      runtime.context.configured = configuredWindow(next.profile.contextWindow);
  },
  async effort(runtime, _next, effortLevel) {
    await running(runtime).applyFlagSettings!({ effortLevel });
  },
  async permissionMode(runtime, next, asked) {
    const answer = await running(runtime).setPermissionMode!(asked);
    if (answer?.mode && answer.mode !== asked)
      throw new Error(`Claude Code runs in ${answer.mode}`);
    const afterPlan = claudePermissionModeAfterPlan(next.session, next.profile);
    if (afterPlan !== "bypassPermissions" || runtime.mayBypass)
      runtime.questions?.continuePlansIn(afterPlan);
  },
};

function running(runtime: ActiveClaudeRuntime) {
  if (!runtime.query || runtime.closed)
    throw new Error("Claude Code is not running yet");
  return runtime.query;
}

function settingsEnvironment(run: ClaudeTurnRun): Record<string, string> {
  return claudeSettingsEnvironment(
    (run.flagSettings.env ?? {}) as Record<string, string | undefined>,
  );
}

function because(
  change: ClaudeLaunchChange,
  reason: string,
): ClaudeLaunchChange {
  const text = redactSecrets(reason).replace(/\s+/g, " ").trim().slice(0, 200);
  return { ...change, text: `${change.text} (${text})` };
}

/**
 * The choices messages bring into one turn: each is applied beside those
 * the turn already took.
 */
export class ClaudeTurnChoices {
  private taken: TurnChoices = {};

  constructor(
    private readonly run: ClaudeTurnRun,
    private readonly runtime: ActiveClaudeRuntime,
  ) {}

  /** Returns what waits for the next turn, as the person reads it. */
  async take(choices: TurnChoices): Promise<string[]> {
    const named = Object.values(choiceOf).filter((choice) => choices[choice]);
    if (named.length === 0) return [];
    try {
      const waiting = await applyClaudeChoices(
        this.runtime,
        await claudeRunWithChoices(this.run, { ...this.taken, ...choices }),
        (field) => named.includes(choiceOf[field]),
      );
      const refused = new Set(waiting.map(({ field }) => choiceOf[field]));
      for (const choice of named)
        if (!refused.has(choice))
          Object.assign(this.taken, { [choice]: choices[choice] });
      return waiting.map(({ text }) => text);
    } catch (error) {
      // The message goes in all the same.
      logClaudeRuntime("kept its choices", this.runtime, error);
      return named.map((choice) => `${choice} ${choices[choice]}`);
    }
  }
}
