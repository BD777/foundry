// What the assistant's settings page keeps current. Most of it is not
// announced by the stream (a device's work and the server's jobs report
// nothing), so each is read on an interval while its section is shown, and
// only while something in it is still moving where the data says so. The
// notice destinations are announced (account_data_changed notifyInstances).

import type {
  KnowledgeEntry,
  KnowledgeMigration,
  KnowledgeMutation,
  KnowledgePublication,
  KnowledgeReplicaForget,
  KnowledgeVault,
  MessageChannelList,
  PersonalAgentMaintenance,
  PersonalAgentNotifyInstancesResult,
  PersonalAgentRunControl,
  PersonalAgentRunSnapshot,
} from "@bd777/foundry-protocol";
import {
  getPersonalAgentNotifyInstances,
  listKnowledgeEntries,
  listKnowledgeMigrations,
  listKnowledgeMutations,
  listKnowledgePublications,
  listKnowledgeReplicaCleanup,
  listKnowledgeVaults,
  listMessageChannels,
  listPersonalAgentMaintenance,
  listPersonalAgentRunControls,
  listPersonalAgentRunSnapshots,
} from "../../api";
import { defineLiveResource } from "../define";

interface AssistantParams {
  /** Undefined: the person's default assistant. */
  assistantId?: string;
}

/** One read of the channels, for a view that only needs them when it opens. */
export function readAssistantChannels(
  assistantId: string | undefined,
): Promise<MessageChannelList> {
  return listMessageChannels(assistantId);
}

/**
 * The message channels and the sources one can read: a new channel leaves
 * "starting" within seconds, which only its device knows.
 */
export const assistantChannels = defineLiveResource<
  MessageChannelList,
  AssistantParams
>({
  name: "assistantChannels",
  scope: "account",
  read: ({ assistantId }) => readAssistantChannels(assistantId),
  fallback: { whileStreamDown: false, pollMs: 15_000 },
});

/**
 * Where the assistant's notices can go, with whether the bot's card buttons
 * reach Foundry. The server announces a test notice going out and any press
 * coming back, so the setting turns to "Card buttons work" without a reload.
 */
export const assistantNotifyInstances = defineLiveResource<
  PersonalAgentNotifyInstancesResult,
  AssistantParams
>({
  name: "assistantNotifyInstances",
  scope: "account",
  read: ({ assistantId }) => getPersonalAgentNotifyInstances(assistantId),
  changedBy: {
    account_data_changed: ({ resources }) =>
      resources.includes("notifyInstances") ? "read" : undefined,
  },
});

const activeMaintenance = ["pending", "waiting", "starting", "running"];

/** The memory upkeep jobs; read every 10 s while one is still active. */
export const assistantMaintenance = defineLiveResource<
  PersonalAgentMaintenance[],
  AssistantParams
>({
  name: "assistantMaintenance",
  scope: "account",
  read: ({ assistantId }) => listPersonalAgentMaintenance(assistantId),
  fallback: {
    whileStreamDown: false,
    pollMs: 10_000,
    while: (jobs) =>
      jobs?.some((job) => activeMaintenance.includes(job.status)) ?? false,
  },
});

export interface AssistantRuns {
  runs: PersonalAgentRunControl[];
  snapshots: PersonalAgentRunSnapshot[];
}

/** The monitored runs and their configuration; read every 5 s while one is monitored. */
export const assistantRuns = defineLiveResource<AssistantRuns, AssistantParams>(
  {
    name: "assistantRuns",
    scope: "account",
    read: async ({ assistantId }) => {
      const [runs, snapshots] = await Promise.all([
        listPersonalAgentRunControls(assistantId),
        listPersonalAgentRunSnapshots(assistantId),
      ]);
      return { runs, snapshots };
    },
    fallback: {
      whileStreamDown: false,
      pollMs: 5_000,
      while: (data) =>
        data?.runs.some(
          (run) => run.state === "monitoring" || run.state === "stop_requested",
        ) ?? false,
    },
  },
);

/** The entries of one knowledge vault. */
export function readKnowledgeEntries(
  assistantId: string | undefined,
  vaultId: string,
): Promise<KnowledgeEntry[]> {
  return listKnowledgeEntries(assistantId, vaultId);
}

export interface AssistantKnowledge {
  vaults: KnowledgeVault[];
  jobs: KnowledgeMutation[];
  publications: KnowledgePublication[];
  moves: KnowledgeMigration[];
  cleanup: KnowledgeReplicaForget[];
  /** The entries of the vault shown: `selected`, else the memory vault. */
  entries: KnowledgeEntry[];
}

/** Something in the knowledge settings is still moving on a device. */
const knowledgeWaiting = (data: AssistantKnowledge | undefined): boolean =>
  data !== undefined &&
  (data.vaults.some((v) => v.state === "waiting" || v.state === "pending") ||
    data.jobs.some((j) =>
      ["pending", "waiting", "writing"].includes(j.status),
    ) ||
    data.moves.some((m) => !["complete", "cancelled"].includes(m.state)) ||
    data.cleanup.some((j) => j.state !== "complete"));

/**
 * The knowledge vaults, their jobs, grants, moves and the entries of the
 * vault shown; read every 3 s while a vault, write, move or cleanup waits.
 */
export const assistantKnowledge = defineLiveResource<
  AssistantKnowledge,
  AssistantParams & { selected: string }
>({
  name: "assistantKnowledge",
  scope: "account",
  read: async ({ assistantId, selected }) => {
    const [vaults, jobs, publications, moves, cleanup] = await Promise.all([
      listKnowledgeVaults(assistantId),
      listKnowledgeMutations(assistantId),
      listKnowledgePublications(assistantId),
      listKnowledgeMigrations(assistantId),
      listKnowledgeReplicaCleanup(assistantId),
    ]);
    const shown =
      vaults.find((v) => v.id === selected) ??
      vaults.find((v) => v.kind === "memory");
    const entries = shown
      ? await listKnowledgeEntries(assistantId, shown.id)
      : [];
    return { vaults, jobs, publications, moves, cleanup, entries };
  },
  fallback: { whileStreamDown: false, pollMs: 3_000, while: knowledgeWaiting },
});
