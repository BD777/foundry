import { browserEventTypes } from "@bd777/foundry-protocol";
import { readIssueEnvironment, type IssueEnvironmentData } from "../../api";
import { defineLiveResource } from "../define";

/** While its run works, an environment is read at most this often. */
export const environmentRunReadMs = 4_000;
/** Until its device answered, an environment is read this often. */
export const environmentPollMs = 4_000;
/**
 * Changes no event names (a preview configuration added, sizes changing
 * outside a run) show within this.
 */
export const environmentSlowReadMs = 60_000;

/**
 * An Issue's environment: read when its device says it changed, at most
 * every few seconds while its run (the execution session) works, and on what
 * may have been missed. Until the device answered it is read every few
 * seconds. The stream announces it, so no poll while the stream is down
 * beyond the slow read.
 */
export const issueEnvironment = defineLiveResource<
  IssueEnvironmentData,
  {
    issueId: string;
    workspaceId?: string | undefined;
    runId?: string | undefined;
  }
>({
  name: "issueEnvironment",
  scope: "workspace",
  key: ({ issueId, runId }) => `${issueId}\u0000${runId ?? ""}`,
  read: async ({ issueId }, signal) =>
    (await readIssueEnvironment(issueId, { signal })).environment,
  changedBy: {
    [browserEventTypes.issueEnvironmentChanged]: (
      change,
      { issueId, workspaceId },
    ) =>
      change.issueId === issueId ||
      (!change.issueId && change.workspaceId === workspaceId)
        ? "read"
        : undefined,
    // The run is the execution session: its events are the run's activity.
    [browserEventTypes.agentSessionEvent]: (event, { runId }) =>
      runId && event.sessionId === runId
        ? { readAtMostEveryMs: environmentRunReadMs }
        : undefined,
  },
  readDelayMs: 0,
  fallback: {
    whileStreamDown: false,
    pollMs: (data) => (data ? environmentSlowReadMs : environmentPollMs),
  },
});
