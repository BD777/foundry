import { useEffect, useRef } from "react";
import type { Issue } from "@bd777/foundry-protocol";
import type { IssueEnvironmentData } from "../../api";
import { issueEnvironment, useLive } from "../../live";

export {
  environmentPollMs,
  environmentRunReadMs,
  environmentSlowReadMs,
} from "../../live";

export interface IssueEnvironmentState {
  data?: IssueEnvironmentData;
  error: string;
}

/**
 * An Issue's environment while it is shown (the live resource
 * `issueEnvironment` keeps it current). A change of the Issue's status, and
 * `reload` (bumped after an action), read it again at once.
 */
export function useIssueEnvironment(
  issue: Issue,
  reload: number,
): IssueEnvironmentState {
  const live = useLive(issueEnvironment, {
    issueId: issue.id,
    workspaceId: issue.workspaceId,
    runId: issue.run?.id,
  });
  const { refresh } = live;
  const seen = useRef({ status: issue.status, reload });
  useEffect(() => {
    if (seen.current.status === issue.status && seen.current.reload === reload)
      return;
    seen.current = { status: issue.status, reload };
    void refresh();
  }, [issue.status, reload, refresh]);

  // A new run of the Issue is a new entry; the last answer shows until it reads.
  const held = useRef<
    { issueId: string; data: IssueEnvironmentData } | undefined
  >(undefined);
  if (live.data) held.current = { issueId: issue.id, data: live.data };
  const data =
    live.data ??
    (held.current?.issueId === issue.id ? held.current.data : undefined);
  return { data, error: live.error ? String(live.error) : "" };
}
