import { useEffect, useRef } from "react";
import type { Issue } from "@bd777/foundry-protocol";
import type { IssueEnvironmentData } from "../../api";
import { issueEnvironment, useLive, useLiveRefresh } from "../../live";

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
  const params = {
    issueId: issue.id,
    workspaceId: issue.workspaceId,
    runId: issue.run?.id,
  };
  const live = useLive(issueEnvironment, params);
  const readAgain = useLiveRefresh(issueEnvironment, params);
  const seen = useRef({ status: issue.status, reload });
  useEffect(() => {
    if (seen.current.status === issue.status && seen.current.reload === reload)
      return;
    seen.current = { status: issue.status, reload };
    // A failed read shows as the entry's error.
    void readAgain().catch(() => undefined);
  }, [issue.status, reload, readAgain]);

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
