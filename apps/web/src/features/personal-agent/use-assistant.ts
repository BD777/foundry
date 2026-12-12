import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  PersonalAgent,
  PersonalAgentItem,
  PersonalAgentOperationSummary,
  PersonalAgentOverview,
  PersonalAgentProposal,
  PersonalAgentTask,
} from "@bd777/foundry-protocol";
import {
  acceptPersonalAgentProposal,
  declinePersonalAgentProposal,
  listPersonalAgentOperations,
  resumePersonalAgent,
  stopPersonalAgent,
  stopPersonalAgentTask,
} from "../../api";
import { serverErrorText } from "../../lib/errors";
import {
  assistantOverview,
  assistantWork,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { conversationProposals } from "./assistant-model";
import { personalItemActions, usePersonalItems } from "./use-personal-items";

export type AssistantLoad =
  | { state: "loading" }
  | { state: "failed"; message: string }
  | { state: "ready"; overview: PersonalAgentOverview };

const noTasks: PersonalAgentTask[] = [];
const noProposals: PersonalAgentProposal[] = [];

/** The open 「事项」 (all of them: the card's count and the helpers they own). */
const openItemsQuery = { view: "open", limit: 200 } as const;
/** Unarchived finished items (auto-archived after 7 days): today's fold plus unread completions. */
const finishedItemsQuery = { view: "finished", limit: 200 } as const;

/**
 * The person's assistant: its state, the proposals waiting for them, the
 * work it follows up and the person's 「事项」. Read when shown, and again when
 * one of its sessions (or a session doing its work) starts or ends, or the
 * stream missed events (live/resources/personal-agent.ts says which).
 */
export function useAssistant(assistantId?: string) {
  const overviewParams = { assistantId };
  const overviewRead = useLive(assistantOverview, overviewParams);
  const refreshOverview = useLiveRefresh(assistantOverview, overviewParams);
  const writeOverview = useLiveMutation(assistantOverview, overviewParams);
  const overview = overviewRead.data;
  const agent = overview?.agent;
  const workParams = { assistantId, workspaceId: agent?.workspaceId ?? "" };
  const workRead = useLive(assistantWork, workParams, {
    enabled: agent !== undefined,
  });
  const refreshWork = useLiveRefresh(assistantWork, workParams);
  const writeWork = useLiveMutation(assistantWork, workParams);
  const proposals = useMemo(
    () =>
      workRead.data
        ? conversationProposals(workRead.data.proposals)
        : noProposals,
    [workRead.data],
  );
  const tasks = workRead.data?.tasks ?? noTasks;
  const openItems = usePersonalItems(assistantId, openItemsQuery);
  const todayItems = usePersonalItems(assistantId, finishedItemsQuery);

  const [operations, setOperations] = useState<PersonalAgentOperationSummary[]>(
    [],
  );
  const [operationsError, setOperationsError] = useState("");
  const hasAgent = agent !== undefined;
  const readOperations = useCallback(async () => {
    try {
      setOperations(await listPersonalAgentOperations(assistantId));
      setOperationsError("");
    } catch (error) {
      setOperationsError(serverErrorText(error));
    }
  }, [assistantId]);
  // The operations follow the work: they are read when its tasks are (the
  // person's answer to a proposal changes only the proposals).
  const readTasks = workRead.data?.tasks;
  useEffect(() => {
    if (hasAgent && readTasks) void readOperations();
  }, [hasAgent, readTasks, readOperations]);

  const load: AssistantLoad = overview
    ? { state: "ready", overview }
    : overviewRead.error
      ? { state: "failed", message: serverErrorText(overviewRead.error) }
      : { state: "loading" };
  const listsError = workRead.error
    ? serverErrorText(workRead.error)
    : operationsError;

  const readLists = useCallback(async () => {
    await Promise.all([
      refreshWork().catch(() => undefined),
      hasAgent ? readOperations() : undefined,
    ]);
  }, [refreshWork, hasAgent, readOperations]);

  const reload = useCallback(async () => {
    await Promise.all([refreshOverview().catch(() => undefined), readLists()]);
  }, [refreshOverview, readLists]);

  const replaceAgent = (next: PersonalAgent) => {
    if (overview)
      writeOverview((current) => ({ ...(current ?? overview), agent: next }));
  };

  return {
    load,
    agent,
    proposals,
    tasks,
    operations,
    listsError,
    /** The person's open 「事项」 (all of them, for the count and the helpers). */
    openItems,
    /** Items updated since the start of today: where the closed ones of today come from. */
    todayItems,
    reload,
    replaceAgent,
    /** Pauses new dispatch and requests execution stops; receipts remain separate. */
    async stopAll(): Promise<string> {
      const answer = await stopPersonalAgent(assistantId);
      replaceAgent(answer.agent);
      await readLists();
      return answer.reply;
    },
    async resume(): Promise<string> {
      const answer = await resumePersonalAgent(assistantId);
      replaceAgent(answer.agent);
      await readLists();
      return answer.reply;
    },
    async answer(
      proposal: PersonalAgentProposal,
      accept: boolean,
    ): Promise<void> {
      const decided = accept
        ? await acceptPersonalAgentProposal(assistantId, proposal.id)
        : await declinePersonalAgentProposal(assistantId, proposal.id);
      writeWork((current) => ({
        tasks: current?.tasks ?? [],
        proposals: (current?.proposals ?? []).map((item) =>
          item.id === decided.id ? decided : item,
        ),
      }));
    },
    async stopTask(task: PersonalAgentTask): Promise<void> {
      await stopPersonalAgentTask(assistantId, task.id);
      await readLists();
    },
    /** Ticks an 「事项」 done, or reopens it; both lists of items show the change. */
    async setItemDone(
      item: PersonalAgentItem,
      done: boolean,
      reason?: string,
    ): Promise<void> {
      await personalItemActions.setStatus(
        assistantId,
        item,
        done ? "done" : "open",
        reason,
      );
      await Promise.all([openItems.reload(), todayItems.reload()]);
    },
  };
}

export type AssistantController = ReturnType<typeof useAssistant>;
