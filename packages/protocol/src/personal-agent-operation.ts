import type {
  ModelAdmissionRefusal,
  SessionModelBindingFacts,
} from "./contract.gen.js";

/** Durable instruction and receipt; live execution state belongs to the session. */
export interface PersonalAgentOperation {
  id: string;
  itemId: string;
  intentRevision: number;
  stepKey: string;
  workspaceId: string;
  sourceSessionId: string;
  sourceInputId?: string;
  targetSessionId?: string;
  replaceOwner?: boolean;
  binding?: SessionModelBindingFacts & {
    deviceId: string;
    agentId?: string;
    profileFingerprint?: string;
    reason?: string;
  };
  taskType?: string;
  /** Retained for operations captured before model choices were pinned directly. */
  executionChoice?: string;
  inputId: string;
  prompt: string;
  snapshotId?: string;
  admissionRefusal?: ModelAdmissionRefusal;
  status: string;
  reason?: string;
  sessionId?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** An operation as a list read (`view=list`) carries it: no prompt, no binding. */
export type PersonalAgentOperationSummary = Omit<
  PersonalAgentOperation,
  "prompt" | "binding"
>;
