import { useRef } from "react";
import type { AgentBackgroundTaskOutput } from "@bd777/foundry-protocol";
import { backgroundTaskOutput, useLive } from "../../../live";

export {
  backgroundOutputFollowRenewMs,
  backgroundOutputPollMs,
  backgroundOutputShownChars,
  mergeBackgroundOutput,
  type ShownBackgroundOutput,
} from "../../../live";

export interface BackgroundTaskOutputState {
  output?: AgentBackgroundTaskOutput;
  error?: string;
  /** Only members read output; this reader is not one. */
  membersOnly: boolean;
}

const initialState: BackgroundTaskOutputState = { membersOnly: false };

/**
 * A background task's output while it is shown (live/resources/chats.ts says
 * how it is kept current). When the task ends, what was shown stays until its
 * last read answers.
 */
export function useBackgroundTaskOutput(
  sessionId: string,
  taskId: string,
  running: boolean,
): BackgroundTaskOutputState {
  const { data } = useLive(backgroundTaskOutput, {
    sessionId,
    taskId,
    running,
  });
  const held = useRef<{
    sessionId: string;
    taskId: string;
    state: BackgroundTaskOutputState;
  }>(undefined);
  if (data) {
    held.current = {
      sessionId,
      taskId,
      state: {
        output: data.shown?.output,
        error: data.error,
        membersOnly: data.membersOnly,
      },
    };
  }
  const previous = held.current;
  return previous?.sessionId === sessionId && previous.taskId === taskId
    ? previous.state
    : initialState;
}
